import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expireAuthorizations } from '../src/authorizations.js';
import {
  createAccountViaApi,
  fundViaService,
  postJson,
  sleep,
  startTestApp,
  uniqueCode,
  type JsonResponse,
  type TestContext,
} from './helpers.js';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await startTestApp();
});

afterAll(async () => {
  await ctx.close();
});

interface AuthorizationBody {
  id?: string;
  status?: 'authorized' | 'captured' | 'voided' | 'expired';
  amount_minor?: number;
  captured_minor?: number;
  remaining_minor?: number;
  account_balance_minor?: number;
  account_reserved_minor?: number;
  merchant_balance_minor?: number;
  error?: { code: string; message: string };
}

interface CaptureBody {
  authorization?: AuthorizationBody;
  transfer?: { id: string; amount_minor: number };
  error?: { code: string; message: string };
}

interface AccountBalanceBody {
  balance_minor: number;
  reserved_minor: number;
  available_minor: number;
}

async function balanceOf(accountId: string): Promise<AccountBalanceBody> {
  const response = await fetch(`${ctx.baseUrl}/v1/accounts/${accountId}/balance`);
  return (await response.json()) as AccountBalanceBody;
}

async function payerWith(major: string): Promise<{ id: string; code: string }> {
  const code = uniqueCode('auth_payer');
  const account = await createAccountViaApi(ctx.baseUrl, { code });
  await fundViaService(ctx.pool, code, major);
  return { id: account.id, code };
}

async function openAuthorization(
  payerId: string,
  merchantId: string,
  amountMinor: number,
  extra: Record<string, unknown> = {},
): Promise<JsonResponse<AuthorizationBody>> {
  return postJson<AuthorizationBody>(
    ctx.baseUrl,
    '/v1/authorizations',
    {
      account_id: payerId,
      merchant_account_id: merchantId,
      amount_minor: amountMinor,
      currency: 'USD',
      ...extra,
    },
    `auth_${randomUUID()}`,
  );
}

describe('authorizations hold funds without moving them', () => {
  it('reserves available balance but leaves the ledger and posting stream untouched', async () => {
    const payer = await payerWith('10.00');
    const merchant = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('auth_merch') });

    const authorization = await openAuthorization(payer.id, merchant.id, 600);
    expect(authorization.status).toBe(201);
    expect(authorization.body.status).toBe('authorized');
    expect(authorization.body.captured_minor).toBe(0);
    expect(authorization.body.remaining_minor).toBe(600);
    expect(authorization.body.account_balance_minor).toBe(1000);

    const balance = await balanceOf(payer.id);
    expect(balance.balance_minor).toBe(1000);
    expect(balance.reserved_minor).toBe(600);
    expect(balance.available_minor).toBe(400);

    // A hold is not a journal entry: no money has moved yet.
    const entries = (await (
      await fetch(`${ctx.baseUrl}/v1/accounts/${payer.id}/entries?limit=100`)
    ).json()) as { total_entries: number };
    expect(entries.total_entries).toBe(1); // the funding credit only

    const counted = await ctx.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM outbox_events WHERE event_type = 'authorization.held' AND aggregate_id = $1`,
      [authorization.body.id],
    );
    expect(counted.rows[0]?.count).toBe('1');
  });

  it('refuses a hold larger than the available balance', async () => {
    const payer = await payerWith('10.00');
    const merchant = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('auth_merch') });

    const refused = await openAuthorization(payer.id, merchant.id, 1001);
    expect(refused.status).toBe(402);
    expect(refused.body.error?.code).toBe('insufficient_funds');

    const allowed = await openAuthorization(payer.id, merchant.id, 1000);
    expect(allowed.status).toBe(201);

    const second = await openAuthorization(payer.id, merchant.id, 1);
    expect(second.status).toBe(402);
  });

  it('stops an authorized hold from being spent by a transfer until it is voided', async () => {
    const payer = await payerWith('10.00');
    const merchant = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('auth_merch') });
    const third = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('auth_third') });
    const authorization = await openAuthorization(payer.id, merchant.id, 1000);

    const blocked = await postJson<{ error?: { code: string } }>(
      ctx.baseUrl,
      '/v1/transfers',
      { from_account_id: payer.id, to_account_id: third.id, amount_minor: 100, currency: 'USD' },
      `auth_${randomUUID()}`,
    );
    expect(blocked.status).toBe(402);

    const voided = await postJson<AuthorizationBody>(
      ctx.baseUrl,
      `/v1/authorizations/${authorization.body.id}/void`,
      {},
      `auth_${randomUUID()}`,
    );
    expect(voided.status).toBe(200);
    expect(voided.body.status).toBe('voided');
    expect(voided.body.account_reserved_minor).toBe(0);

    const allowed = await postJson<{ id?: string }>(
      ctx.baseUrl,
      '/v1/transfers',
      { from_account_id: payer.id, to_account_id: third.id, amount_minor: 100, currency: 'USD' },
      `auth_${randomUUID()}`,
    );
    expect(allowed.status).toBe(201);
    expect((await balanceOf(payer.id)).available_minor).toBe(900);
  });

  it('rejects an authorization whose accounts and currency disagree', async () => {
    const payer = await payerWith('10.00');
    const eur = await createAccountViaApi(ctx.baseUrl, {
      code: uniqueCode('auth_eur'),
      currency: 'EUR',
    });
    const refused = await openAuthorization(payer.id, eur.id, 100);
    expect(refused.status).toBe(422);
    expect(refused.body.error?.code).toBe('currency_mismatch');
  });

  it('refuses to reserve beyond the available balance at the database level', async () => {
    const payer = await payerWith('1.00');
    const client = await ctx.pool.connect();
    try {
      await client.query('BEGIN');
      await expect(
        client.query('UPDATE accounts SET reserved_minor = reserved_minor + 1001 WHERE id = $1', [payer.id]),
      ).rejects.toThrow(/accounts_reserved_within_available/);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });
});

describe('captures convert a hold into posted money', () => {
  it('captures the full authorization and releases the hold', async () => {
    const payer = await payerWith('10.00');
    const merchant = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('auth_merch') });
    const authorization = await openAuthorization(payer.id, merchant.id, 1000);

    const capture = await postJson<CaptureBody>(
      ctx.baseUrl,
      `/v1/authorizations/${authorization.body.id}/captures`,
      {},
      `cap_${randomUUID()}`,
    );
    expect(capture.status).toBe(201);
    expect(capture.body.authorization?.status).toBe('captured');
    expect(capture.body.authorization?.captured_minor).toBe(1000);
    expect(capture.body.authorization?.remaining_minor).toBe(0);
    expect(capture.body.authorization?.account_reserved_minor).toBe(0);
    expect(capture.body.transfer?.amount_minor).toBe(1000);

    expect((await balanceOf(payer.id)).balance_minor).toBe(0);
    expect((await balanceOf(merchant.id)).balance_minor).toBe(1000);

    const second = await postJson<CaptureBody>(
      ctx.baseUrl,
      `/v1/authorizations/${authorization.body.id}/captures`,
      {},
      `cap_${randomUUID()}`,
    );
    expect(second.status).toBe(409);
    expect(second.body.error?.code).toBe('authorization_not_capturable');

    const events = await ctx.pool.query<{ event_type: string }>(
      `SELECT event_type FROM outbox_events WHERE aggregate_id = $1 ORDER BY id`,
      [authorization.body.id],
    );
    expect(events.rows.map((row) => row.event_type)).toEqual([
      'authorization.held',
      'authorization.captured',
    ]);
  });

  it('supports partial captures and keeps the remainder held', async () => {
    const payer = await payerWith('10.00');
    const merchant = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('auth_merch') });
    const authorization = await openAuthorization(payer.id, merchant.id, 1000);

    const first = await postJson<CaptureBody>(
      ctx.baseUrl,
      `/v1/authorizations/${authorization.body.id}/captures`,
      { amount_minor: 400 },
      `cap_${randomUUID()}`,
    );
    expect(first.status).toBe(201);
    expect(first.body.authorization?.status).toBe('authorized');
    expect(first.body.authorization?.captured_minor).toBe(400);
    expect(first.body.authorization?.remaining_minor).toBe(600);

    const mid = await balanceOf(payer.id);
    expect(mid.balance_minor).toBe(600);
    expect(mid.reserved_minor).toBe(600);
    expect(mid.available_minor).toBe(0);

    const rest = await postJson<CaptureBody>(
      ctx.baseUrl,
      `/v1/authorizations/${authorization.body.id}/captures`,
      {},
      `cap_${randomUUID()}`,
    );
    expect(rest.status).toBe(201);
    expect(rest.body.authorization?.status).toBe('captured');
    expect(rest.body.authorization?.captured_minor).toBe(1000);

    const after = await balanceOf(payer.id);
    expect(after.balance_minor).toBe(0);
    expect(after.reserved_minor).toBe(0);
    expect((await balanceOf(merchant.id)).balance_minor).toBe(1000);
  });

  it('refuses to capture more than the uncaptured amount', async () => {
    const payer = await payerWith('10.00');
    const merchant = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('auth_merch') });
    const authorization = await openAuthorization(payer.id, merchant.id, 500);

    const tooMuch = await postJson<CaptureBody>(
      ctx.baseUrl,
      `/v1/authorizations/${authorization.body.id}/captures`,
      { amount_minor: 501 },
      `cap_${randomUUID()}`,
    );
    expect(tooMuch.status).toBe(422);
    expect(tooMuch.body.error?.code).toBe('capture_exceeds_authorization');
  });

  it('voids the remainder after a partial capture', async () => {
    const payer = await payerWith('10.00');
    const merchant = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('auth_merch') });
    const authorization = await openAuthorization(payer.id, merchant.id, 1000);

    await postJson<CaptureBody>(
      ctx.baseUrl,
      `/v1/authorizations/${authorization.body.id}/captures`,
      { amount_minor: 300 },
      `cap_${randomUUID()}`,
    );

    const voided = await postJson<AuthorizationBody>(
      ctx.baseUrl,
      `/v1/authorizations/${authorization.body.id}/void`,
      {},
      `auth_${randomUUID()}`,
    );
    expect(voided.status).toBe(200);
    expect(voided.body.status).toBe('voided');
    expect(voided.body.captured_minor).toBe(300);
    expect(voided.body.remaining_minor).toBe(700);
    expect(voided.body.account_reserved_minor).toBe(0);

    const payerBalance = await balanceOf(payer.id);
    expect(payerBalance.balance_minor).toBe(700);
    expect(payerBalance.available_minor).toBe(700);

    const refused = await postJson<CaptureBody>(
      ctx.baseUrl,
      `/v1/authorizations/${authorization.body.id}/captures`,
      {},
      `cap_${randomUUID()}`,
    );
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('authorization_not_capturable');
  });

  it('refuses to capture after expiry and releases the hold in the expiry job', async () => {
    const payer = await payerWith('5.00');
    const merchant = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('auth_merch') });
    const authorization = await openAuthorization(payer.id, merchant.id, 500, {
      expires_in_seconds: 1,
    });
    expect(authorization.status).toBe(201);

    await sleep(1200);

    const refused = await postJson<CaptureBody>(
      ctx.baseUrl,
      `/v1/authorizations/${authorization.body.id}/captures`,
      {},
      `cap_${randomUUID()}`,
    );
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('authorization_expired');

    const before = await balanceOf(payer.id);
    expect(before.reserved_minor).toBe(500);

    const expired = await expireAuthorizations(ctx.pool, { limit: 50 });
    expect(expired.expired).toBeGreaterThanOrEqual(1);
    expect(expired.authorization_ids).toContain(authorization.body.id);

    const after = await balanceOf(payer.id);
    expect(after.reserved_minor).toBe(0);
    expect(after.available_minor).toBe(500);

    const view = (await (
      await fetch(`${ctx.baseUrl}/v1/authorizations/${authorization.body.id}`)
    ).json()) as AuthorizationBody;
    expect(view.status).toBe('expired');
  });

  it('replays a repeated capture instead of capturing twice', async () => {
    const payer = await payerWith('10.00');
    const merchant = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('auth_merch') });
    const authorization = await openAuthorization(payer.id, merchant.id, 500);
    const key = `cap_${randomUUID()}`;

    const first = await postJson<CaptureBody>(
      ctx.baseUrl,
      `/v1/authorizations/${authorization.body.id}/captures`,
      { amount_minor: 200 },
      key,
    );
    const second = await postJson<CaptureBody>(
      ctx.baseUrl,
      `/v1/authorizations/${authorization.body.id}/captures`,
      { amount_minor: 200 },
      key,
    );

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers.get('ledgerline-idempotent-replay')).toBe('true');
    expect(second.body.transfer?.id).toBe(first.body.transfer?.id);

    const transfers = await ctx.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM transfers WHERE reference = $1",
      [`authorization:${authorization.body.id}`],
    );
    expect(transfers.rows[0]?.count).toBe('1');
    expect((await balanceOf(payer.id)).balance_minor).toBe(800);
  });

  it('caps concurrent partial captures at the authorized amount', async () => {
    const payer = await payerWith('10.00');
    const merchant = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('auth_merch') });
    const authorization = await openAuthorization(payer.id, merchant.id, 1000);

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        postJson<CaptureBody>(
          ctx.baseUrl,
          `/v1/authorizations/${authorization.body.id}/captures`,
          { amount_minor: 300 },
          `cap_${randomUUID()}`,
        ),
      ),
    );

    const byStatus = responses.reduce<Record<string, number>>((acc, response) => {
      acc[String(response.status)] = (acc[String(response.status)] ?? 0) + 1;
      return acc;
    }, {});
    console.log(JSON.stringify({ scenario: '5 concurrent 300 captures on a 1000 authorization', byStatus }));

    expect(byStatus).toEqual({ '201': 3, '422': 2 });

    const view = (await (
      await fetch(`${ctx.baseUrl}/v1/authorizations/${authorization.body.id}`)
    ).json()) as AuthorizationBody;
    expect(view.captured_minor).toBe(900);
    expect(view.remaining_minor).toBe(100);
    expect(view.account_reserved_minor).toBe(100);
    expect((await balanceOf(merchant.id)).balance_minor).toBe(900);
  });

  it('makes a capture refundable like any other transfer', async () => {
    const payer = await payerWith('10.00');
    const merchant = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('auth_merch') });
    const authorization = await openAuthorization(payer.id, merchant.id, 1000);
    const capture = await postJson<CaptureBody>(
      ctx.baseUrl,
      `/v1/authorizations/${authorization.body.id}/captures`,
      {},
      `cap_${randomUUID()}`,
    );
    expect(capture.status).toBe(201);

    const refund = await postJson<{ amount_minor?: number; error?: { code: string } }>(
      ctx.baseUrl,
      `/v1/transfers/${capture.body.transfer!.id}/refunds`,
      { amount_minor: 400 },
      `rf_${randomUUID()}`,
    );
    expect(refund.status).toBe(201);
    expect(refund.body.amount_minor).toBe(400);
    expect((await balanceOf(payer.id)).balance_minor).toBe(400);
    expect((await balanceOf(merchant.id)).balance_minor).toBe(600);
  });
});
