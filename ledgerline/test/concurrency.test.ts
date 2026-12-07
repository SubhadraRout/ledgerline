import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

interface ScenarioResult {
  requests: number;
  succeeded: number;
  refused: number;
  other: Record<string, number>;
  duration_ms: number;
  retries_reported: number;
  from_final: number;
  to_final: number;
  transfers_in_ledger: number;
}

async function runScenario(input: {
  name: string;
  startingMajor: string;
  amountMinor: number;
  requests: number;
}): Promise<ScenarioResult> {
  const code = uniqueCode('conc_src');
  const from = await createAccountViaApi(ctx.baseUrl, { code });
  const to = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('conc_dst') });
  await fundViaService(ctx.pool, code, input.startingMajor);

  const started = performance.now();
  const responses = await Promise.all(
    Array.from({ length: input.requests }, () =>
      postTransfer(
        ctx.baseUrl,
        { from_account_id: from.id, to_account_id: to.id, amount_minor: input.amountMinor },
        `conc_${randomUUID()}`,
      ),
    ),
  );
  const durationMs = performance.now() - started;

  const other: Record<string, number> = {};
  let succeeded = 0;
  let refused = 0;
  let retriesReported = 0;
  for (const response of responses) {
    if (response.status === 201) succeeded += 1;
    else if (response.status === 402) refused += 1;
    else other[String(response.status)] = (other[String(response.status)] ?? 0) + 1;
    retriesReported += Number(response.headers.get('ledgerline-serialization-retries') ?? '0');
  }

  const balances = await ctx.pool.query<{ id: string; balance_minor: string }>(
    'SELECT id, balance_minor FROM accounts WHERE id = ANY($1::uuid[])',
    [[from.id, to.id]],
  );
  const balanceOf = (id: string) => Number(balances.rows.find((row) => row.id === id)?.balance_minor ?? '0');

  const result: ScenarioResult = {
    requests: input.requests,
    succeeded,
    refused,
    other,
    duration_ms: Math.round(durationMs),
    retries_reported: retriesReported,
    from_final: balanceOf(from.id),
    to_final: balanceOf(to.id),
    transfers_in_ledger: await countTransfersFor(ctx.pool, from.id, to.id),
  };
  console.log(JSON.stringify({ scenario: input.name, ...result }));
  return result;
}

describe('concurrency safety on shared accounts', () => {
  it('serialises 100 competing debits so exactly the funded amount moves and nothing goes negative', async () => {
    const result = await runScenario({
      name: '100 concurrent transfers, only 50 funded',
      startingMajor: '50.00',
      amountMinor: 100,
      requests: 100,
    });

    expect(result.other).toEqual({});
    expect(result.succeeded).toBe(50);
    expect(result.refused).toBe(50);
    expect(result.transfers_in_ledger).toBe(50);
    expect(result.from_final).toBe(0);
    expect(result.to_final).toBe(5000);

    const negative = await ctx.pool.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM accounts WHERE balance_minor < -overdraft_allowed_minor',
    );
    expect(Number(negative.rows[0]?.count)).toBe(0);

    // Every entry in the whole database is balanced.
    const unbalanced = await ctx.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM (
         SELECT entry_id
           FROM postings
          GROUP BY entry_id
         HAVING sum(CASE WHEN direction = 'credit' THEN amount_minor ELSE -amount_minor END) <> 0
       ) broken`,
    );
    expect(Number(unbalanced.rows[0]?.count)).toBe(0);
  });

  it('commits all 100 transfers exactly once when the source is funded for all of them', async () => {
    const result = await runScenario({
      name: '100 concurrent transfers, fully funded',
      startingMajor: '100.00',
      amountMinor: 100,
      requests: 100,
    });

    expect(result.other).toEqual({});
    expect(result.succeeded).toBe(100);
    expect(result.refused).toBe(0);
    expect(result.transfers_in_ledger).toBe(100);
    expect(result.from_final).toBe(0);
    expect(result.to_final).toBe(10000);

    // The materialised balances equal the posting streams for both accounts.
    const drift = await ctx.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM accounts a
        WHERE a.balance_minor <> coalesce((
          SELECT sum(CASE WHEN p.direction = 'credit' THEN p.amount_minor ELSE -p.amount_minor END)
            FROM postings p WHERE p.account_id = a.id
        ), 0)`,
    );
    expect(Number(drift.rows[0]?.count)).toBe(0);
  });
});
