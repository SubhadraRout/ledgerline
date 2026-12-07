import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAccountViaApi,
  fundViaService,
  postJson,
  postTransfer,
  startTestApp,
  uniqueCode,
  type TestContext,
} from './helpers.js';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await startTestApp();
});

afterAll(async () => {
  await ctx.close();
});

interface RefundBody {
  id?: string;
  transfer_id?: string;
  kind?: 'refund' | 'reversal';
  amount_minor?: number;
  refunded_total_minor?: number;
  refundable_minor?: number;
  from_account_balance_minor?: number;
  to_account_balance_minor?: number;
  entry_id?: string;
  error?: { code: string; message: string };
}

async function openTransfer(sendMinor: number): Promise<{
  from: { id: string };
  to: { id: string };
  transferId: string;
}> {
  const code = uniqueCode('rf_src');
  const from = await createAccountViaApi(ctx.baseUrl, { code });
  const to = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('rf_dst') });
  await fundViaService(ctx.pool, code, '50.00');
  const transfer = await postTransfer(
    ctx.baseUrl,
    { from_account_id: from.id, to_account_id: to.id, amount_minor: sendMinor },
    `rf_${randomUUID()}`,
  );
  expect(transfer.status).toBe(201);
  return { from, to, transferId: transfer.body.id! };
}

describe('refunds as compensating entries', () => {
  it('refunds the whole transfer with a mirror entry and restores both balances', async () => {
    const { from, to, transferId } = await openTransfer(1200);

    const refund = await postJson<RefundBody>(
      ctx.baseUrl,
      `/v1/transfers/${transferId}/refunds`,
      {},
      `rf_${randomUUID()}`,
    );

    expect(refund.status).toBe(201);
    expect(refund.body.kind).toBe('refund');
    expect(refund.body.amount_minor).toBe(1200);
    expect(refund.body.refunded_total_minor).toBe(1200);
    expect(refund.body.refundable_minor).toBe(0);
    expect(refund.body.from_account_balance_minor).toBe(5000);
    expect(refund.body.to_account_balance_minor).toBe(0);

    // The compensating entry mirrors the original: debit the recipient,
    // credit the payer, same amount.
    const postings = await ctx.pool.query<{
      account_id: string;
      direction: string;
      amount_minor: string;
    }>(
      'SELECT account_id, direction, amount_minor FROM postings WHERE entry_id = $1 ORDER BY id',
      [refund.body.entry_id],
    );
    expect(postings.rows).toHaveLength(2);
    const debit = postings.rows.find((row) => row.direction === 'debit')!;
    const credit = postings.rows.find((row) => row.direction === 'credit')!;
    expect(debit.account_id).toBe(to.id);
    expect(credit.account_id).toBe(from.id);
    expect(debit.amount_minor).toBe(credit.amount_minor);

    // The original entry is untouched and still balanced.
    const original = await ctx.pool.query<{ postings: string; residual: string }>(
      `SELECT count(*)::text AS postings,
              sum(CASE WHEN direction = 'credit' THEN amount_minor ELSE -amount_minor END)::text AS residual
         FROM postings
        WHERE entry_id = (SELECT id FROM journal_entries WHERE transfer_id = $1)`,
      [transferId],
    );
    expect(original.rows[0]?.postings).toBe('2');
    expect(Number(original.rows[0]?.residual)).toBe(0);

    // The transfer now reports itself as fully refunded.
    const transferView = await fetch(`${ctx.baseUrl}/v1/transfers/${transferId}`);
    const viewed = (await transferView.json()) as {
      refunded_minor: number;
      refundable_minor: number;
    };
    expect(viewed.refunded_minor).toBe(1200);
    expect(viewed.refundable_minor).toBe(0);
  });

  it('supports partial refunds and defaults to the remaining amount', async () => {
    const { transferId } = await openTransfer(1200);

    const first = await postJson<RefundBody>(
      ctx.baseUrl,
      `/v1/transfers/${transferId}/refunds`,
      { amount_minor: 500, reason: 'damaged item' },
      `rf_${randomUUID()}`,
    );
    expect(first.status).toBe(201);
    expect(first.body.refundable_minor).toBe(700);

    const second = await postJson<RefundBody>(
      ctx.baseUrl,
      `/v1/transfers/${transferId}/refunds`,
      { reason: 'rest of the order' },
      `rf_${randomUUID()}`,
    );
    expect(second.status).toBe(201);
    expect(second.body.amount_minor).toBe(700);
    expect(second.body.refundable_minor).toBe(0);

    const third = await postJson<RefundBody>(
      ctx.baseUrl,
      `/v1/transfers/${transferId}/refunds`,
      { amount_minor: 1 },
      `rf_${randomUUID()}`,
    );
    expect(third.status).toBe(409);
    expect(third.body.error?.code).toBe('transfer_fully_refunded');

    const rows = await ctx.pool.query<{ count: string; total: string }>(
      `SELECT count(*)::text AS count, sum(amount_minor)::text AS total
         FROM refunds WHERE transfer_id = $1`,
      [transferId],
    );
    expect(rows.rows[0]?.count).toBe('2');
    expect(Number(rows.rows[0]?.total)).toBe(1200);
  });

  it('refuses a refund larger than the unrefunded amount', async () => {
    const { transferId } = await openTransfer(1200);
    const refund = await postJson<RefundBody>(
      ctx.baseUrl,
      `/v1/transfers/${transferId}/refunds`,
      { amount_minor: 1201 },
      `rf_${randomUUID()}`,
    );
    expect(refund.status).toBe(422);
    expect(refund.body.error?.code).toBe('refund_exceeds_transfer');
  });

  it('lets the database refuse a refund that overdraws the transfer', async () => {
    const { transferId } = await openTransfer(1000);
    const client = await ctx.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO refunds (transfer_id, amount_minor, currency) VALUES ($1, $2, 'USD')`,
        [transferId, 1001],
      );
      await expect(client.query('COMMIT')).rejects.toThrow(/exceeds the transfer amount/);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  });

  it('cannot refund money the recipient has already spent', async () => {
    const { from, to, transferId } = await openTransfer(1000);
    const carol = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('rf_carol') });
    const spend = await postTransfer(
      ctx.baseUrl,
      { from_account_id: to.id, to_account_id: carol.id, amount_minor: 900 },
      `rf_${randomUUID()}`,
    );
    expect(spend.status).toBe(201);

    const tooMuch = await postJson<RefundBody>(
      ctx.baseUrl,
      `/v1/transfers/${transferId}/refunds`,
      { amount_minor: 500 },
      `rf_${randomUUID()}`,
    );
    expect(tooMuch.status).toBe(402);
    expect(tooMuch.body.error?.code).toBe('insufficient_funds');

    const exact = await postJson<RefundBody>(
      ctx.baseUrl,
      `/v1/transfers/${transferId}/refunds`,
      { amount_minor: 100 },
      `rf_${randomUUID()}`,
    );
    expect(exact.status).toBe(201);
    expect(exact.body.to_account_balance_minor).toBe(0);
    expect(exact.body.from_account_balance_minor).toBe(5000 - 1000 + 100);
    expect(from.id).toBeTruthy();
  });

  it('does not refund money that is held for a capture', async () => {
    const { to, transferId } = await openTransfer(1000);
    const merchant = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('rf_merchant') });
    const hold = await postJson<{ id?: string }>(
      ctx.baseUrl,
      '/v1/authorizations',
      {
        account_id: to.id,
        merchant_account_id: merchant.id,
        amount_minor: 600,
        currency: 'USD',
      },
      `rf_${randomUUID()}`,
    );
    expect(hold.status).toBe(201);

    const held = await postJson<RefundBody>(
      ctx.baseUrl,
      `/v1/transfers/${transferId}/refunds`,
      { amount_minor: 500 },
      `rf_${randomUUID()}`,
    );
    expect(held.status).toBe(402);

    const unheld = await postJson<RefundBody>(
      ctx.baseUrl,
      `/v1/transfers/${transferId}/refunds`,
      { amount_minor: 400 },
      `rf_${randomUUID()}`,
    );
    expect(unheld.status).toBe(201);
    // 1000 received - 400 refunded = 600 left, of which 600 is still held.
    expect(unheld.body.to_account_balance_minor).toBe(600);
  });

  it('replays a repeated refund instead of refunding twice', async () => {
    const { transferId } = await openTransfer(700);
    const key = `rf_${randomUUID()}`;
    const first = await postJson<RefundBody>(
      ctx.baseUrl,
      `/v1/transfers/${transferId}/refunds`,
      { amount_minor: 200 },
      key,
    );
    const second = await postJson<RefundBody>(
      ctx.baseUrl,
      `/v1/transfers/${transferId}/refunds`,
      { amount_minor: 200 },
      key,
    );

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers.get('ledgerline-idempotent-replay')).toBe('true');
    expect(second.body.id).toBe(first.body.id);

    const rows = await ctx.pool.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM refunds WHERE transfer_id = $1',
      [transferId],
    );
    expect(rows.rows[0]?.count).toBe('1');

    const view = (await (await fetch(`${ctx.baseUrl}/v1/transfers/${transferId}`)).json()) as {
      refunded_minor: number;
    };
    expect(view.refunded_minor).toBe(200);
  });

  it('caps concurrent refunds at the transfer amount', async () => {
    const { transferId } = await openTransfer(1000);

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        postJson<RefundBody>(
          ctx.baseUrl,
          `/v1/transfers/${transferId}/refunds`,
          { amount_minor: 300 },
          `rf_${randomUUID()}`,
        ),
      ),
    );

    const byStatus = responses.reduce<Record<string, number>>((acc, response) => {
      acc[String(response.status)] = (acc[String(response.status)] ?? 0) + 1;
      return acc;
    }, {});
    console.log(JSON.stringify({ scenario: '10 concurrent 300 refunds on a 1000 transfer', byStatus }));

    // The three winners move 900; the remaining 100 cannot satisfy a 300
    // request, so the losers are refused for exceeding the unrefunded amount.
    expect(byStatus).toEqual({ '201': 3, '422': 7 });

    const totals = await ctx.pool.query<{ total: string; count: string }>(
      'SELECT coalesce(sum(amount_minor), 0)::text AS total, count(*)::text AS count FROM refunds WHERE transfer_id = $1',
      [transferId],
    );
    expect(Number(totals.rows[0]?.total)).toBe(900);
    expect(totals.rows[0]?.count).toBe('3');

    const view = (await (await fetch(`${ctx.baseUrl}/v1/transfers/${transferId}`)).json()) as {
      refundable_minor: number;
    };
    expect(view.refundable_minor).toBe(100);
  });
});

describe('reversals', () => {
  it('reverses an untouched transfer in full and only once', async () => {
    const { transferId } = await openTransfer(900);

    const reversal = await postJson<RefundBody>(
      ctx.baseUrl,
      `/v1/transfers/${transferId}/reversal`,
      {},
      `rev_${randomUUID()}`,
    );
    expect(reversal.status).toBe(201);
    expect(reversal.body.kind).toBe('reversal');
    expect(reversal.body.amount_minor).toBe(900);
    expect(reversal.body.refundable_minor).toBe(0);

    const again = await postJson<RefundBody>(
      ctx.baseUrl,
      `/v1/transfers/${transferId}/reversal`,
      {},
      `rev_${randomUUID()}`,
    );
    expect(again.status).toBe(409);
    expect(again.body.error?.code).toBe('transfer_fully_refunded');
  });

  it('refuses a reversal once part of the transfer has been refunded', async () => {
    const { transferId } = await openTransfer(800);
    const partial = await postJson<RefundBody>(
      ctx.baseUrl,
      `/v1/transfers/${transferId}/refunds`,
      { amount_minor: 300 },
      `rf_${randomUUID()}`,
    );
    expect(partial.status).toBe(201);

    const reversal = await postJson<RefundBody>(
      ctx.baseUrl,
      `/v1/transfers/${transferId}/reversal`,
      {},
      `rev_${randomUUID()}`,
    );
    expect(reversal.status).toBe(409);
    expect(reversal.body.error?.code).toBe('refund_not_possible');
  });
});

describe('ledger invariants after refunds', () => {
  it('keeps every entry balanced, every balance equal to its postings, and exposes refund entries', async () => {
    const { from, transferId } = await openTransfer(1500);
    const refund = await postJson<RefundBody>(
      ctx.baseUrl,
      `/v1/transfers/${transferId}/refunds`,
      { amount_minor: 600 },
      `rf_${randomUUID()}`,
    );
    expect(refund.status).toBe(201);

    const unbalanced = await ctx.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM (
         SELECT entry_id FROM postings
          GROUP BY entry_id
         HAVING sum(CASE WHEN direction = 'credit' THEN amount_minor ELSE -amount_minor END) <> 0
       ) broken`,
    );
    expect(Number(unbalanced.rows[0]?.count)).toBe(0);

    const drift = await ctx.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM accounts a
        WHERE a.balance_minor <> coalesce((
          SELECT sum(CASE WHEN p.direction = 'credit' THEN p.amount_minor ELSE -p.amount_minor END)
            FROM postings p WHERE p.account_id = a.id), 0)`,
    );
    expect(Number(drift.rows[0]?.count)).toBe(0);

    const entries = (await (
      await fetch(`${ctx.baseUrl}/v1/accounts/${from.id}/entries?limit=100`)
    ).json()) as {
      entries: { transfer_id: string | null; refund_id: string | null; net_amount_minor: number }[];
    };
    const refundEntry = entries.entries.find((entry) => entry.refund_id !== null)!;
    expect(refundEntry).toBeDefined();
    expect(refundEntry.transfer_id).toBeNull();
    // The payer gets 600 back, so the entry credits their liability account.
    expect(refundEntry.net_amount_minor).toBe(600);
  });
});
