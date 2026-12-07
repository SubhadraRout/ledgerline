import { testDatabaseUrl } from '../src/config.js';
import { createPool } from '../src/db.js';
import { migrate } from '../src/migrate.js';

export default async function setup(): Promise<void> {
  const pool = createPool(testDatabaseUrl(), { max: 2 });
  try {
    const result = await migrate(pool);
    if (result.applied.length > 0) {
      console.log(`test database migrated: ${result.applied.join(', ')}`);
    }
  } finally {
    await pool.end();
  }
}
