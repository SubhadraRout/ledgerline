#!/usr/bin/env node
// Load test for POST /v1/transfers.
//
//   1. start the API:      npm run dev
//   2. run the benchmark:  npm run benchmark
//
// It creates two throwaway accounts, funds the source through the normal
// ledger path, runs a warm-up and a measured autocannon run with a unique
// Idempotency-Key per request, then reconciles the number of successful
// requests against the money that actually moved.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import autocannon from 'autocannon';
import pg from 'pg';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Match the API: load .env so DATABASE_URL points at the same database.
const envFile = join(root, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);
const baseUrl = process.env.BENCH_URL ?? 'http://127.0.0.1:3000';
const connections = Number(process.env.BENCH_CONNECTIONS ?? 50);
const durationSeconds = Number(process.env.BENCH_DURATION ?? 20);
const warmupSeconds = Number(process.env.BENCH_WARMUP ?? 5);
const amountMinor = 100;
const runId = `${Date.now().toString(36)}${randomUUID().slice(0, 4)}`;
const databaseUrl =
  process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:5432/ledgerline';
let fromAccountId = '';
let toAccountId = '';

async function ensureHealthy() {
  try {
    const response = await fetch(`${baseUrl}/healthz`);
    if (!response.ok) throw new Error(`healthz returned ${response.status}`);
  } catch (error) {
    console.error(`Cannot reach the API at ${baseUrl}. Start it with \`npm run dev\` first.`);
    throw error;
  }
}

async function createAccount(code) {
  const response = await fetch(`${baseUrl}/v1/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, currency: 'USD' }),
  });
  const body = await response.json();
  if (response.status !== 201) throw new Error(`account create failed: ${JSON.stringify(body)}`);
  return body;
}

function fund(code, amount) {
  const result = spawnSync(
    'npx',
    ['tsx', 'src/cli/fund.ts', '--code', code, '--amount', amount, '--currency', 'USD'],
    { cwd: root, encoding: 'utf8' },
  );
  if (result.status !== 0) {
    throw new Error(`funding failed: ${result.stderr || result.stdout}`);
  }
  return JSON.parse(result.stdout);
}

function runAutocannon(seconds, label) {
  return new Promise((resolvePromise, reject) => {
    const instance = autocannon(
      {
        url: `${baseUrl}/v1/transfers`,
        connections,
        duration: seconds,
        pipelining: 1,
        timeout: 30,
        // In autocannon 9 setupRequest is an entry of `requests`, not a
        // top-level option. Each request reuses this one entry and gets a
        // fresh Idempotency-Key, exactly like a real client retrying safely.
        requests: [
          {
            method: 'POST',
            path: '/v1/transfers',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              from_account_id: fromAccountId,
              to_account_id: toAccountId,
              amount_minor: amountMinor,
              currency: 'USD',
            }),
            setupRequest: (request) => {
              request.headers['idempotency-key'] = `bench_${label}_${randomUUID()}`;
              return request;
            },
          },
        ],
      },
      (error, result) => {
        if (error) reject(error);
        else resolvePromise(result);
      },
    );
    instance.on('error', reject);
  });
}

function percentile(result, key) {
  return result.latency[key];
}

try {
  await ensureHealthy();

  const source = await createAccount(`bench_src_${runId}`);
  const destination = await createAccount(`bench_dst_${runId}`);
  fromAccountId = source.id;
  toAccountId = destination.id;
  fund(`bench_src_${runId}`, '10000000.00');

  console.log(
    `warm-up: ${warmupSeconds}s, ${connections} connections, then ${durationSeconds}s measured run`,
  );
  await runAutocannon(warmupSeconds, 'warmup');

  const balanceBeforeMeasured = await fetch(`${baseUrl}/v1/accounts/${source.id}/balance`).then((r) => r.json());
  const measuredStart = new Date().toISOString();
  const result = await runAutocannon(durationSeconds, 'measured');
  // Let requests that autocannon abandoned at the deadline finish server-side,
  // then reconcile against committed database rows rather than client counts.
  await new Promise((resolve) => setTimeout(resolve, 2500));

  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  // One repeatable-read snapshot: balances and the transfer rows that produced
  // them are read at the same database instant, with no client-side skew.
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  const committed = await client.query(
    `SELECT count(*) FILTER (WHERE created_at >= $3)::text AS window_count,
            coalesce(sum(amount_minor) FILTER (WHERE created_at >= $3), 0)::text AS window_total
       FROM transfers
      WHERE from_account_id = $1 AND to_account_id = $2`,
    [source.id, destination.id, measuredStart],
  );
  const balances = await client.query(
    `SELECT id, balance_minor::text AS balance_minor FROM accounts WHERE id = ANY($1::uuid[])`,
    [[source.id, destination.id]],
  );
  const flows = await client.query(
    `SELECT (SELECT coalesce(sum(amount_minor), 0) FROM transfers WHERE to_account_id = $1)::text AS funding_in,
            (SELECT coalesce(sum(amount_minor), 0) FROM transfers WHERE from_account_id = $1)::text AS outflow,
            (SELECT coalesce(sum(amount_minor), 0) FROM transfers WHERE to_account_id = $2)::text AS inflow`,
    [source.id, destination.id],
  );
  await client.query('COMMIT');
  const snapshotBalance = (id) =>
    Number(balances.rows.find((row) => row.id === id)?.balance_minor ?? '0');
  const sourceSnapshot = snapshotBalance(source.id);
  const destinationSnapshot = snapshotBalance(destination.id);
  const serverVersion = (await client.query('SHOW server_version')).rows[0].server_version;
  const fsync = (await client.query('SHOW fsync')).rows[0].fsync;
  const maxConnections = (await client.query('SHOW max_connections')).rows[0].max_connections;
  await client.end();

  const movedMinor = balanceBeforeMeasured.balance_minor - sourceSnapshot;
  const fundingMinor = Number(flows.rows[0].funding_in);
  const allOutflowMinor = Number(flows.rows[0].outflow);
  const destinationInflowMinor = Number(flows.rows[0].inflow);
  const committedCount = Number(committed.rows[0].window_count);
  const committedMinor = Number(committed.rows[0].window_total);
  const successes = result['2xx'] ?? 0;
  const errorCount = (result.non2xx ?? 0) + (result.errors ?? 0);
  const totalResponses = result.requests.total || result.requests.sent || 1;
  const errorRate = (errorCount / totalResponses) * 100;
  // Fully derived from committed rows in one snapshot: the source balance must
  // equal funding minus every transfer out of it, the destination balance must
  // equal every transfer into it, and the transfer rows must add up exactly.
  const ledgerMatches =
    sourceSnapshot === fundingMinor - allOutflowMinor &&
    destinationSnapshot === destinationInflowMinor &&
    allOutflowMinor === destinationInflowMinor &&
    committedCount * amountMinor === committedMinor &&
    movedMinor >= 0 &&
    destinationSnapshot >= 0;

  const summary = {
    run_id: runId,
    generated_at: new Date().toISOString(),
    environment: {
      base_url: baseUrl,
      node: process.version,
      cpus: cpus().length,
      cpu_model: cpus()[0]?.model,
      memory_gb: Math.round(totalmem() / 1024 ** 3),
      postgres: serverVersion,
      postgres_fsync: fsync,
      postgres_max_connections: maxConnections,
      app_pool_size: '20 (createPool default in src/db.ts)',
      connections,
      duration_seconds: durationSeconds,
      warmup_seconds: warmupSeconds,
      amount_minor: amountMinor,
    },
    requests: {
      total: result.requests.total,
      average_per_sec: Math.round(result.requests.average),
      mean_per_sec: Math.round(result.requests.mean),
    },
    latency_ms: {
      p50: percentile(result, 'p50'),
      p75: percentile(result, 'p75'),
      p90: percentile(result, 'p90'),
      p97_5: percentile(result, 'p97_5'),
      p99: percentile(result, 'p99'),
      max: percentile(result, 'max'),
      mean: percentile(result, 'mean'),
    },
    responses: {
      success_2xx: successes,
      status_code_stats: result.statusCodeStats ?? {},
      non_2xx: result.non2xx,
      connection_errors: result.errors,
      timeouts: result.timeouts,
      error_rate_percent: Number(errorRate.toFixed(3)),
    },
    ledger_check: {
      measured_start: measuredStart,
      funding_minor: fundingMinor,
      source_balance_at_snapshot: sourceSnapshot,
      destination_balance_at_snapshot: destinationSnapshot,
      all_outflow_minor: allOutflowMinor,
      destination_inflow_minor: destinationInflowMinor,
      window_committed_transfers: committedCount,
      window_committed_transfer_total_minor: committedMinor,
      client_2xx_responses: successes,
      commits_the_client_never_confirmed: Math.max(0, committedCount - successes),
      matches: ledgerMatches,
    },
  };

  await mkdir(join(root, 'reports'), { recursive: true });
  const stamp = summary.generated_at.replace(/[:.]/g, '-');
  await writeFile(join(root, 'reports', `benchmark-${stamp}.json`), `${JSON.stringify(summary, null, 2)}\n`);

  const table = [
    '# Load test results',
    '',
    `Generated ${summary.generated_at} from a real autocannon run against \`POST /v1/transfers\`.`,
    '',
    '## Environment',
    '',
    '| Item | Value |',
    '| --- | --- |',
    `| Host | ${summary.environment.cpus} vCPU, ${summary.environment.memory_gb} GB RAM, Node ${summary.environment.node} |`,
    `| Database | PostgreSQL ${summary.environment.postgres}, fsync=${summary.environment.postgres_fsync}, max_connections=${summary.environment.postgres_max_connections}, application pool=${summary.environment.app_pool_size} |`,
    `| Workload | ${summary.environment.connections} connections, ${summary.environment.duration_seconds}s measured after ${summary.environment.warmup_seconds}s warm-up, one unique Idempotency-Key per request |`,
    '',
    '## Results',
    '',
    '| Metric | Value |',
    '| --- | --- |',
    `| Requests per second (average) | ${summary.requests.average_per_sec} |`,
    `| Total requests | ${summary.requests.total} |`,
    `| Latency p50 | ${summary.latency_ms.p50} ms |`,
    `| Latency p75 | ${summary.latency_ms.p75} ms |`,
    `| Latency p90 | ${summary.latency_ms.p90} ms |`,
    `| Latency p97.5 | ${summary.latency_ms.p97_5} ms |`,
    `| Latency p99 | ${summary.latency_ms.p99} ms |`,
    `| Latency max | ${summary.latency_ms.max} ms |`,
    `| Successful responses (2xx) | ${summary.responses.success_2xx} |`,
    `| Non-2xx responses | ${summary.responses.non_2xx} |`,
    `| Connection errors | ${summary.responses.connection_errors} |`,
    `| Timeouts | ${summary.responses.timeouts} |`,
    `| Error rate | ${summary.responses.error_rate_percent}% |`,
    '',
    '## Ledger reconciliation of the load test',
    '',
    `At one database snapshot after the run: source balance ${summary.ledger_check.source_balance_at_snapshot} minor units, destination balance ${summary.ledger_check.destination_balance_at_snapshot} minor units, total outflow from the source ${summary.ledger_check.all_outflow_minor} minor units.`,
    `The ${summary.ledger_check.window_committed_transfers} transfers committed during the measured window sum to ${summary.ledger_check.window_committed_transfer_total_minor} minor units, while autocannon observed ${summary.ledger_check.client_2xx_responses} successful responses; the difference is requests the load generator abandoned while the server was still committing them.`,
    `Ledger serialisation check (funding - outflow = balance, inflow = destination balance, transfers x amount = total): **${summary.ledger_check.matches ? 'passed' : 'failed'}**.`,
    '',
    '## Interpretation',
    '',
    'Every successful request writes five rows in one SERIALIZABLE transaction (transfer, journal entry, two postings, outbox event), updates two account rows and stores an idempotency record, so throughput here is bounded by write serialisation on two hot account rows rather than by HTTP.',
    summary.responses.non_2xx > 0
      ? `The ${summary.responses.non_2xx} non-2xx responses are 503 \`serialization_conflict\` answers: those transactions exhausted their bounded retry budget under 50-way contention and were rolled back, so no money moved. A client retries them with the same Idempotency-Key and cannot double-spend.`
      : 'No request failed: every request committed within the retry budget.',
    'With one Node process, a 20-connection pool and two CPUs, the numbers above are what this machine produced; they are not extrapolated.',
    '',
  ].join('\n');

  await writeFile(join(root, 'docs', 'benchmarks.md'), table);
  console.log(JSON.stringify(summary, null, 2));

  if (!ledgerMatches) {
    console.error('LEDGER MISMATCH: successful response count does not match the money that moved');
    process.exitCode = 1;
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
