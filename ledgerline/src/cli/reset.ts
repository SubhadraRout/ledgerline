import { config } from '../config.js';
import { createPool } from '../db.js';
import { migrate } from '../migrate.js';

// Explicitly destructive: requires --yes or CONFIRM_DATABASE_RESET=yes.
if (!process.argv.includes('--yes') && process.env.CONFIRM_DATABASE_RESET !== 'yes') {
  console.error(
    'Refusing to drop the schema. Re-run as `npm run db:reset -- --yes` (drops every table in DATABASE_URL).',
  );
  process.exit(1);
}

const pool = createPool(config.databaseUrl, { max: 2 });
try {
  await pool.query('DROP SCHEMA public CASCADE');
  await pool.query('CREATE SCHEMA public');
  const result = await migrate(pool);
  console.log(`schema reset and ${result.applied.length} migration(s) applied`);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
