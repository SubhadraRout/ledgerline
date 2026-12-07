import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAccountViaApi,
  fundViaService,
  getBalance,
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

describe('service health', () => {
  it('reports database connectivity', async () => {
    const response = await fetch(`${ctx.baseUrl}/healthz`);
    const body = (await response.json()) as { status: string; database: string; latency_ms: number };
    expect(response.status).toBe(200);
    expect(body.status).toBe('ok');
    expect(body.database).toBe('ok');
    expect(body.latency_ms).toBeGreaterThanOrEqual(0);
  });
});

describe('accounts', () => {
  it('creates an account at zero balance and lists no entries', async () => {
    const account = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('zero') });
    expect(account.balance_minor).toBe(0);

    const balance = await getBalance(ctx.baseUrl, account.id);
    expect(balance.balance_minor).toBe(0);
    expect(balance.currency).toBe('USD');

    const entries = await fetch(`${ctx.baseUrl}/v1/accounts/${account.id}/entries`);
    const body = (await entries.json()) as { total_entries: number; entries: unknown[] };
    expect(body.total_entries).toBe(0);
    expect(body.entries).toEqual([]);
  });

  it('rejects duplicate account codes with 409', async () => {
    const code = uniqueCode('dup');
    await createAccountViaApi(ctx.baseUrl, { code });
    const response = await fetch(`${ctx.baseUrl}/v1/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, currency: 'USD' }),
    });
    expect(response.status).toBe(409);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe('account_exists');
  });

  it('rejects unknown accounts with 404', async () => {
    const response = await fetch(`${ctx.baseUrl}/v1/accounts/${randomUUID()}/balance`);
    expect(response.status).toBe(404);
  });
});

describe('transfers', () => {
  it('posts a balanced double-entry transfer and updates both balances', async () => {
    const codeA = uniqueCode('src');
    const codeB = uniqueCode('dst');
    const from = await createAccountViaApi(ctx.baseUrl, { code: codeA });
    const to = await createAccountViaApi(ctx.baseUrl, { code: codeB });
    await fundViaService(ctx.pool, codeA, '100.00');

    const result = await postTransfer(
      ctx.baseUrl,
      { from_account_id: from.id, to_account_id: to.id, amount_minor: 2500, description: 'invoice 42' },
      `test_${randomUUID()}`,
    );
    expect(result.status).toBe(201);
    expect(result.body.amount_minor).toBe(2500);
    expect(result.body.from_account_balance_minor).toBe(7500);
    expect(result.body.to_account_balance_minor).toBe(2500);

    expect((await getBalance(ctx.baseUrl, from.id)).balance_minor).toBe(7500);
    expect((await getBalance(ctx.baseUrl, to.id)).balance_minor).toBe(2500);

    const entriesResponse = await fetch(`${ctx.baseUrl}/v1/accounts/${from.id}/entries`);
    const entries = (await entriesResponse.json()) as {
      total_entries: number;
      entries: {
        entry_id: string;
        transfer_id: string;
        net_amount_minor: number;
        postings: { direction: string; amount_minor: number; account_code: string }[];
      }[];
    };
    // Two entries touch the source account: the funding credit and this transfer.
    expect(entries.total_entries).toBe(2);
    const entry = entries.entries.find((candidate) => candidate.transfer_id === result.body.id)!;
    expect(entry).toBeDefined();
    expect(entry.net_amount_minor).toBe(-2500);
    expect(entry.postings).toHaveLength(2);
    const debit = entry.postings.find((posting) => posting.direction === 'debit')!;
    const credit = entry.postings.find((posting) => posting.direction === 'credit')!;
    expect(debit.account_code).toBe(codeA);
    expect(credit.account_code).toBe(codeB);
    expect(debit.amount_minor).toBe(credit.amount_minor);

    const { rows } = await ctx.pool.query<{ residual: string }>(
      `SELECT sum(CASE WHEN direction = 'credit' THEN amount_minor ELSE -amount_minor END)::text AS residual
         FROM postings WHERE entry_id = $1`,
      [entry.entry_id],
    );
    expect(Number(rows[0]?.residual)).toBe(0);
  });

  it('refuses to overdraw an account and leaves the ledger untouched', async () => {
    const codeA = uniqueCode('poor');
    const codeB = uniqueCode('rich');
    const from = await createAccountViaApi(ctx.baseUrl, { code: codeA });
    const to = await createAccountViaApi(ctx.baseUrl, { code: codeB });
    await fundViaService(ctx.pool, codeA, '10.00');

    const key = `test_${randomUUID()}`;
    const result = await postTransfer(
      ctx.baseUrl,
      { from_account_id: from.id, to_account_id: to.id, amount_minor: 1001 },
      key,
    );
    expect(result.status).toBe(402);
    expect(result.body.error?.code).toBe('insufficient_funds');
    expect((await getBalance(ctx.baseUrl, from.id)).balance_minor).toBe(1000);
    expect((await getBalance(ctx.baseUrl, to.id)).balance_minor).toBe(0);

    const transfers = await ctx.pool.query('SELECT 1 FROM transfers WHERE from_account_id = $1', [from.id]);
    expect(transfers.rowCount).toBe(0);
  });

  it('allows spending down to an explicitly allowed overdraft and no further', async () => {
    const code = uniqueCode('overdraft');
    const from = await createAccountViaApi(ctx.baseUrl, { code, overdraftAllowedMinor: 500 });
    const to = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('od_dst') });

    const allowed = await postTransfer(
      ctx.baseUrl,
      { from_account_id: from.id, to_account_id: to.id, amount_minor: 500 },
      `test_${randomUUID()}`,
    );
    expect(allowed.status).toBe(201);
    expect((await getBalance(ctx.baseUrl, from.id)).balance_minor).toBe(-500);

    const refused = await postTransfer(
      ctx.baseUrl,
      { from_account_id: from.id, to_account_id: to.id, amount_minor: 1 },
      `test_${randomUUID()}`,
    );
    expect(refused.status).toBe(402);
  });

  it('rejects a transfer that mixes currencies', async () => {
    const from = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('usd') });
    const to = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('eur'), currency: 'EUR' });
    const result = await postTransfer(
      ctx.baseUrl,
      { from_account_id: from.id, to_account_id: to.id, amount_minor: 100, currency: 'USD' },
      `test_${randomUUID()}`,
    );
    expect(result.status).toBe(422);
    expect(result.body.error?.code).toBe('currency_mismatch');
  });

  it('rejects a transfer to the same account', async () => {
    const account = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('self') });
    const result = await postTransfer(
      ctx.baseUrl,
      { from_account_id: account.id, to_account_id: account.id, amount_minor: 100 },
      `test_${randomUUID()}`,
    );
    expect(result.status).toBe(422);
    expect(result.body.error?.code).toBe('invalid_transfer');
  });

  it('requires an Idempotency-Key header', async () => {
    const from = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('nokey') });
    const to = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('nokey2') });
    const response = await fetch(`${ctx.baseUrl}/v1/transfers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from_account_id: from.id, to_account_id: to.id, amount_minor: 100, currency: 'USD' }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe('idempotency_key_required');
  });

  it('rejects a fractional amount at the API boundary', async () => {
    const from = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('frac') });
    const to = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('frac2') });
    const response = await fetch(`${ctx.baseUrl}/v1/transfers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': `test_${randomUUID()}` },
      body: JSON.stringify({ from_account_id: from.id, to_account_id: to.id, amount_minor: 10.5, currency: 'USD' }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe('validation_error');
  });
});

describe('database-level guarantees', () => {
  async function withClient<T>(fn: (client: import('pg').PoolClient) => Promise<T>): Promise<T> {
    const client = await ctx.pool.connect();
    try {
      return await fn(client);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }
  }

  it('refuses to commit an unbalanced journal entry', async () => {
    const from = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('unbal') });
    const to = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('unbal2') });
    await withClient(async (client) => {
      await client.query('BEGIN');
      const transferId = randomUUID();
      await client.query(
        `INSERT INTO transfers (id, from_account_id, to_account_id, amount_minor, currency)
         VALUES ($1, $2, $3, 100, 'USD')`,
        [transferId, from.id, to.id],
      );
      const entryId = randomUUID();
      await client.query(`INSERT INTO journal_entries (id, transfer_id, description) VALUES ($1, $2, 'bad')`, [
        entryId,
        transferId,
      ]);
      await client.query(
        `INSERT INTO postings (entry_id, account_id, direction, amount_minor, currency)
         VALUES ($1, $2, 'debit', 100, 'USD')`,
        [entryId, from.id],
      );
      await expect(client.query('COMMIT')).rejects.toThrow(/unbalanced/);
    });
  });

  it('refuses a negative or zero posting amount', async () => {
    const account = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('neg') });
    const to = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('neg2') });
    await withClient(async (client) => {
      await client.query('BEGIN');
      const transferId = randomUUID();
      await client.query(
        `INSERT INTO transfers (id, from_account_id, to_account_id, amount_minor, currency)
         VALUES ($1, $2, $3, 100, 'USD')`,
        [transferId, account.id, to.id],
      );
      const entryId = randomUUID();
      await client.query(`INSERT INTO journal_entries (id, transfer_id, description) VALUES ($1, $2, 'bad')`, [
        entryId,
        transferId,
      ]);
      await expect(
        client.query(
          `INSERT INTO postings (entry_id, account_id, direction, amount_minor, currency)
           VALUES ($1, $2, 'debit', -100, 'USD'),
                  ($1, $3, 'credit', -100, 'USD')`,
          [entryId, account.id, to.id],
        ),
      ).rejects.toThrow(/postings_amount_minor_check/);
    });
  });

  it('refuses a balance that drifts from the posting stream', async () => {
    const account = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('drift') });
    await withClient(async (client) => {
      await client.query('BEGIN');
      await client.query('UPDATE accounts SET balance_minor = balance_minor + 1 WHERE id = $1', [account.id]);
      await expect(client.query('COMMIT')).rejects.toThrow(/does not match posting stream/);
    });
  });

  it('refuses postings in a currency that differs from the account currency', async () => {
    const usd = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('cur_usd') });
    const eur = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('cur_eur'), currency: 'EUR' });
    await withClient(async (client) => {
      await client.query('BEGIN');
      const transferId = randomUUID();
      await client.query(
        `INSERT INTO transfers (id, from_account_id, to_account_id, amount_minor, currency)
         VALUES ($1, $2, $3, 100, 'USD')`,
        [transferId, usd.id, eur.id],
      );
      const entryId = randomUUID();
      await client.query(`INSERT INTO journal_entries (id, transfer_id, description) VALUES ($1, $2, 'bad')`, [
        entryId,
        transferId,
      ]);
      await client.query(
        `INSERT INTO postings (entry_id, account_id, direction, amount_minor, currency)
         VALUES ($1, $2, 'debit', 100, 'USD'), ($1, $3, 'credit', 100, 'USD')`,
        [entryId, usd.id, eur.id],
      );
      await expect(client.query('COMMIT')).rejects.toThrow(/does not match account currency/);
    });
  });
});
