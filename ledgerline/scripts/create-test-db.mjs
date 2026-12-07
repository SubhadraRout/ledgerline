#!/usr/bin/env node
// Create the database named by TEST_DATABASE_URL if it does not exist yet.
//
// CI uses this instead of a psql client step, so the same command runs on a
// GitHub runner, in a container and on a laptop. It connects to the maintenance
// database of DATABASE_URL and only issues CREATE DATABASE for a name that
// matches a strict identifier pattern.
import pg from 'pg';

const databaseUrl = process.env.DATABASE_URL;
const testDatabaseUrl = process.env.TEST_DATABASE_URL;

if (!databaseUrl || !testDatabaseUrl) {
  console.error('DATABASE_URL and TEST_DATABASE_URL must both be set');
  process.exit(1);
}

const testUrl = new URL(testDatabaseUrl);
const databaseName = decodeURIComponent(testUrl.pathname.replace(/^\//, ''));
if (!/^[a-z_][a-z0-9_]{0,62}$/.test(databaseName)) {
  console.error(`refusing to create a database with an unsafe name: ${databaseName}`);
  process.exit(1);
}

const adminUrl = new URL(databaseUrl);
adminUrl.pathname = '/postgres';

const client = new pg.Client({ connectionString: adminUrl.toString() });
await client.connect();
try {
  const existing = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [databaseName]);
  if (existing.rowCount) {
    console.log(`database ${databaseName} already exists`);
  } else {
    await client.query(`CREATE DATABASE ${databaseName}`);
    console.log(`created database ${databaseName}`);
  }
} finally {
  await client.end();
}
