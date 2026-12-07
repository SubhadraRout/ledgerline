import { config } from '../config.js';
import { createPool } from '../db.js';
import { migrate } from '../migrate.js';

const pool = createPool(config.databaseUrl, { max: 2 });
try {
  const result = await migrate(pool);
  console.log(
    result.applied.length === 0
      ? `no migrations to apply (${result.skipped.length} already applied)`
      : `applied ${result.applied.join(', ')} (${result.skipped.length} already applied)`,
  );
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
