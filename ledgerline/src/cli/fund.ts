// Fund an account from the external settlement account.
//   tsx src/cli/fund.ts --code bench_a --amount 1000000.00 --currency USD
import { config } from '../config.js';
import { createPool } from '../db.js';
import { fundAccount } from '../funding.js';
import { parseMajorToMinor } from '../money.js';

function arg(name: string, fallback?: string): string {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) {
    if (fallback !== undefined) return fallback;
    throw new Error(`missing --${name}`);
  }
  const value = process.argv[index + 1];
  if (!value) throw new Error(`missing value for --${name}`);
  return value;
}

const code = arg('code');
const currency = arg('currency', 'USD');
const major = arg('amount');

const pool = createPool(config.databaseUrl, { max: 2 });
try {
  const amountMinor = parseMajorToMinor(major, currency);
  const result = await fundAccount(pool, { code, amountMinor, currency });
  console.log(
    JSON.stringify(
      {
        account_id: result.account.id,
        code: result.account.code,
        currency: result.account.currency,
        funded_minor: Number(amountMinor),
        balance_minor: result.account.balance_minor,
        transfer_id: result.transfer.id,
      },
      null,
      2,
    ),
  );
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
