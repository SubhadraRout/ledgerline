#!/usr/bin/env node
// Start a PostgreSQL 16 server from the binaries shipped with the
// `embedded-postgres` dev dependency. This is a zero-root fallback for machines
// without Docker; the canonical setup in this repository is Docker Compose.
//
//   npm run db:local            # start on 127.0.0.1:55432 (idempotent)
//   npm run db:local -- stop    # stop it
//   npm run db:local -- status  # is it running?
//   npm run db:local -- reset   # stop, delete .pgdata, start fresh
//
// It creates the `ledgerline` and `ledgerline_test` databases on first start.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = join(root, '.pgdata');
const socketDir = join(dataDir, 'socket');
const logFile = join(root, 'logs', 'postgres.log');
const port = Number(process.env.PG_PORT ?? 55432);
const user = 'postgres';
const command = process.argv[2] ?? 'start';

function binary(name) {
  const candidates = [
    join(root, 'node_modules', '@embedded-postgres', 'linux-x64', 'native', 'bin', name),
    join(root, 'node_modules', '@embedded-postgres', 'darwin-arm64', 'native', 'bin', name),
    join(root, 'node_modules', '@embedded-postgres', 'darwin-x64', 'native', 'bin', name),
    join(root, 'node_modules', '@embedded-postgres', 'windows-x64', 'native', 'bin', `${name}.exe`),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    console.error(
      'No embedded PostgreSQL binaries found. Run `npm install` first, or use Docker: docker compose up -d postgres',
    );
    process.exit(1);
  }
  return found;
}

function run(name, args, options = {}) {
  const result = spawnSync(binary(name), args, { stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function isRunning() {
  if (!existsSync(join(dataDir, 'PG_VERSION'))) return false;
  const result = spawnSync(binary('pg_ctl'), ['-D', dataDir, 'status'], { stdio: 'ignore' });
  return result.status === 0;
}

async function ensureDatabases() {
  const { default: pg } = await import('pg');
  const admin = new pg.Client({
    host: '127.0.0.1',
    port,
    user,
    database: 'postgres',
  });
  await admin.connect();
  try {
    for (const db of ['ledgerline', 'ledgerline_test']) {
      const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [db]);
      if (rowCount === 0) {
        await admin.query(`CREATE DATABASE ${db} OWNER ${user}`);
        console.log(`created database ${db}`);
      }
    }
  } finally {
    await admin.end();
  }
}

async function start() {
  mkdirSync(dirname(logFile), { recursive: true });

  if (!existsSync(join(dataDir, 'PG_VERSION'))) {
    console.log(`initialising PostgreSQL 16 cluster in ${dataDir}`);
    const status = run('initdb', ['-D', dataDir, '-U', user, '--auth=trust', '-E', 'UTF8', '--locale=C'], {
      stdio: 'inherit',
    });
    if (status !== 0) process.exit(status);
    writeFileSync(join(dataDir, 'ledgerline.readme'), 'Local PostgreSQL 16 cluster for Ledgerline. Safe to delete with `npm run db:local -- reset`.\n');
  }

  mkdirSync(socketDir, { recursive: true });

  if (isRunning()) {
    console.log(`PostgreSQL already running on 127.0.0.1:${port}`);
  } else {
    const status = run('pg_ctl', [
      '-D',
      dataDir,
      '-l',
      logFile,
      '-o',
      `-p ${port} -k ${socketDir} -c listen_addresses=127.0.0.1 -c max_connections=200`,
      '-w',
      'start',
    ]);
    if (status !== 0) {
      console.error(`postgres failed to start, see ${logFile}`);
      process.exit(status);
    }
  }

  await ensureDatabases();
  console.log(`PostgreSQL 16 ready: postgres://${user}@127.0.0.1:${port}/ledgerline (trust auth, local only)`);
}

function stop() {
  if (!isRunning()) {
    console.log('PostgreSQL is not running');
    return;
  }
  if (run('pg_ctl', ['-D', dataDir, '-m', 'fast', 'stop', '-w']) !== 0) process.exit(1);
  console.log('PostgreSQL stopped');
}

switch (command) {
  case 'start':
    await start();
    break;
  case 'stop':
    stop();
    break;
  case 'status':
    console.log(isRunning() ? `running on 127.0.0.1:${port}` : 'not running');
    break;
  case 'reset':
    stop();
    rmSync(dataDir, { recursive: true, force: true });
    await start();
    break;
  default:
    console.error(`unknown command: ${command}`);
    process.exit(1);
}
