// Release holds whose authorization window has passed.
//   npm run authorizations:expire
import { expireAuthorizations } from '../authorizations.js';
import { config } from '../config.js';
import { createPool } from '../db.js';

const pool = createPool(config.databaseUrl, { max: 2 });
try {
  const result = await expireAuthorizations(pool);
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
