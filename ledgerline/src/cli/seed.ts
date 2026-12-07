import { config } from '../config.js';
import { createPool } from '../db.js';
import { fundAccount, ensureAccount } from '../funding.js';
import { parseMajorToMinor } from '../money.js';

const pool = createPool(config.databaseUrl, { max: 4 });
try {
  const alice = await ensureAccount(pool, { code: 'alice', currency: 'USD' });
  const bob = await ensureAccount(pool, { code: 'bob', currency: 'USD' });
  const carol = await ensureAccount(pool, { code: 'carol', currency: 'USD', overdraftAllowedMinor: 0n });

  if (alice.balance_minor === 0) {
    await fundAccount(pool, { code: 'alice', amountMinor: parseMajorToMinor('250.00', 'USD'), currency: 'USD' });
  }
  if (bob.balance_minor === 0) {
    await fundAccount(pool, { code: 'bob', amountMinor: parseMajorToMinor('25.00', 'USD'), currency: 'USD' });
  }

  console.log(
    JSON.stringify(
      {
        accounts: [
          { code: 'alice', id: alice.id },
          { code: 'bob', id: bob.id },
          { code: 'carol', id: carol.id },
        ],
        next: 'POST /v1/transfers with an Idempotency-Key header (see README)',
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
