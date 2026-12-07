import { config } from '../config.js';
import { createPool } from '../db.js';
import { IdempotencyStore } from '../idempotency.js';

const pool = createPool(config.databaseUrl, { max: 2 });
try {
  const store = new IdempotencyStore(pool, { ttlHours: config.idempotencyTtlHours });
  const deleted = await store.cleanupExpired();
  console.log(JSON.stringify({ deleted_expired_keys: deleted, at: new Date().toISOString() }));
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
