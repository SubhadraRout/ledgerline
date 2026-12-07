import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdempotencyStore } from '../src/idempotency.js';
import {
  countTransfersFor,
  createAccountViaApi,
  fundViaService,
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

async function fundedPair(): Promise<{ from: { id: string }; to: { id: string }; code: string }> {
  const code = uniqueCode('idem_src');
  const from = await createAccountViaApi(ctx.baseUrl, { code });
  const to = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('idem_dst') });
  await fundViaService(ctx.pool, code, '10.00');
  return { from, to, code };
}

describe('idempotent transfers', () => {
  it('replays the stored response for a repeated request instead of moving money twice', async () => {
    const { from, to } = await fundedPair();
    const key = `idem_${randomUUID()}`;
    const body = { from_account_id: from.id, to_account_id: to.id, amount_minor: 300 };

    const first = await postTransfer(ctx.baseUrl, body, key);
    const second = await postTransfer(ctx.baseUrl, body, key);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);
    expect(second.headers.get('ledgerline-idempotent-replay')).toBe('true');
    expect(await countTransfersFor(ctx.pool, from.id, to.id)).toBe(1);

    const balance = await ctx.pool.query<{ balance_minor: string }>(
      'SELECT balance_minor FROM accounts WHERE id = $1',
      [to.id],
    );
    expect(Number(balance.rows[0]?.balance_minor)).toBe(300);
  });

  it('returns 409 when the same key is reused with a different body', async () => {
    const { from, to } = await fundedPair();
    const key = `idem_${randomUUID()}`;

    const first = await postTransfer(
      ctx.baseUrl,
      { from_account_id: from.id, to_account_id: to.id, amount_minor: 100 },
      key,
    );
    expect(first.status).toBe(201);

    const second = await postTransfer(
      ctx.baseUrl,
      { from_account_id: from.id, to_account_id: to.id, amount_minor: 200 },
      key,
    );
    expect(second.status).toBe(409);
    expect(second.body.error?.code).toBe('idempotency_key_reuse');
    expect(await countTransfersFor(ctx.pool, from.id, to.id)).toBe(1);
  });

  it('creates exactly one transfer for 20 concurrent identical requests', async () => {
    const { from, to } = await fundedPair();
    const key = `idem_${randomUUID()}`;
    const body = { from_account_id: from.id, to_account_id: to.id, amount_minor: 250 };

    const responses = await Promise.all(
      Array.from({ length: 20 }, () => postTransfer(ctx.baseUrl, body, key)),
    );

    const statuses = responses.map((response) => response.status);
    const ids = new Set(responses.map((response) => response.body.id));
    const transfers = await countTransfersFor(ctx.pool, from.id, to.id);

    console.log(
      JSON.stringify({
        scenario: '20 concurrent identical requests',
        statuses: statuses.reduce<Record<string, number>>((acc, status) => {
          acc[String(status)] = (acc[String(status)] ?? 0) + 1;
          return acc;
        }, {}),
        distinct_transfer_ids: ids.size,
        transfers_in_ledger: transfers,
        replayed: responses.filter((r) => r.headers.get('ledgerline-idempotent-replay') === 'true').length,
      }),
    );

    expect(statuses.every((status) => status === 201 || status === 409)).toBe(true);
    expect(statuses.filter((status) => status === 201).length).toBeGreaterThanOrEqual(1);
    expect(ids.size).toBe(1);
    expect(transfers).toBe(1);

    const balance = await ctx.pool.query<{ balance_minor: string }>(
      'SELECT balance_minor FROM accounts WHERE id = $1',
      [to.id],
    );
    expect(Number(balance.rows[0]?.balance_minor)).toBe(250);
  });

  it('stores deterministic business errors so a retry sees the same failure', async () => {
    const from = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('idem_poor') });
    const to = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('idem_poor2') });
    const key = `idem_${randomUUID()}`;
    const body = { from_account_id: from.id, to_account_id: to.id, amount_minor: 500 };

    const first = await postTransfer(ctx.baseUrl, body, key);
    const second = await postTransfer(ctx.baseUrl, body, key);

    expect(first.status).toBe(402);
    expect(second.status).toBe(402);
    expect(second.headers.get('ledgerline-idempotent-replay')).toBe('true');
    expect(second.body.error?.code).toBe('insufficient_funds');
    expect(await countTransfersFor(ctx.pool, from.id, to.id)).toBe(0);
  });

  it('deletes expired keys during cleanup and keeps live ones', async () => {
    const store = new IdempotencyStore(ctx.pool, { ttlHours: 24 });
    const expiredKey = `expired_${randomUUID()}`;
    const liveKey = `live_${randomUUID()}`;
    await ctx.pool.query(
      `INSERT INTO idempotency_keys (route, key, request_hash, state, expires_at)
       VALUES ('POST /v1/transfers', $1, 'hash', 'completed', now() - interval '1 second'),
              ('POST /v1/transfers', $2, 'hash', 'completed', now() + interval '1 hour')`,
      [expiredKey, liveKey],
    );

    const deleted = await store.cleanupExpired();
    expect(deleted).toBeGreaterThanOrEqual(1);

    const rows = await ctx.pool.query<{ key: string }>(
      'SELECT key FROM idempotency_keys WHERE key = ANY($1::text[])',
      [[expiredKey, liveKey]],
    );
    expect(rows.rows.map((row) => row.key)).toEqual([liveKey]);
  });
});
