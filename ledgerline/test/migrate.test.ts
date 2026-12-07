import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testDatabaseUrl } from '../src/config.js';
import { createPool, type Pool } from '../src/db.js';
import { migrate } from '../src/migrate.js';

let pool: Pool;
const schema = `mig_${randomUUID().replace(/-/g, '').slice(0, 12)}`;

beforeAll(() => {
  pool = createPool(testDatabaseUrl(), { max: 2 });
});

afterAll(async () => {
  await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await pool.end();
});

describe('migrations', () => {
  it('applies every migration to a fresh schema and is idempotent on re-run', async () => {
    const first = await migrate(pool, { schema });
    expect(first.applied).toEqual(['001_init.sql', '002_provider_feed.sql', '003_payments.sql']);
    expect(first.skipped).toEqual([]);

    const second = await migrate(pool, { schema });
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(['001_init.sql', '002_provider_feed.sql', '003_payments.sql']);

    const { rows } = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1
          AND table_name IN ('accounts', 'transfers', 'journal_entries', 'postings',
                             'idempotency_keys', 'outbox_events', 'webhook_deliveries', 'provider_events',
                             'authorizations', 'refunds')
        ORDER BY table_name`,
      [schema],
    );
    expect(rows.map((row) => row.table_name)).toEqual([
      'accounts',
      'authorizations',
      'idempotency_keys',
      'journal_entries',
      'outbox_events',
      'postings',
      'provider_events',
      'refunds',
      'transfers',
      'webhook_deliveries',
    ]);
  });

  it('rejects an unsafe schema name', async () => {
    await expect(migrate(pool, { schema: 'bad; drop schema public' })).rejects.toThrow(/invalid schema/);
  });
});
