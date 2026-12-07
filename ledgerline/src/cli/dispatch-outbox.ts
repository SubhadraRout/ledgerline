import { config } from '../config.js';
import { createPool } from '../db.js';
import { dispatchDueEvents } from '../outbox.js';

const pool = createPool(config.databaseUrl, { max: 4 });
try {
  const summary = await dispatchDueEvents(pool, { maxDurationMs: 120_000 });
  console.log(JSON.stringify(summary, null, 2));
  if (summary.exhausted > 0) process.exitCode = 2;
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
