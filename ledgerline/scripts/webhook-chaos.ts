/**
 * End-to-end webhook chaos demonstration.
 *
 * Starts the real API and a hostile receiver, creates and funds real accounts,
 * posts one transfer, delivers the outbox event through 500s, timeouts and a
 * lost response, then proves:
 *   - every attempt was correctly signed,
 *   - the receiver applied the payment exactly once (event-id dedupe),
 *   - the outbox recorded every attempt and delivered the event once,
 *   - the ledger still reconciles against the provider feed.
 *
 *   npm run chaos:webhooks
 */
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../src/app.js';
import { config } from '../src/config.js';
import { createPool } from '../src/db.js';
import { fundAccount } from '../src/funding.js';
import { parseMajorToMinor } from '../src/money.js';
import { dispatchDueEvents, outboxStatus } from '../src/outbox.js';
import { reconcile, renderMarkdown, writeReport } from '../src/reconcile.js';
import { ChaosReceiver } from './chaos-receiver.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runId = `${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
const pool = createPool(config.databaseUrl, { max: 10 });
const app = buildApp({ pool, logger: false });
const receiver = new ChaosReceiver(config.webhookSecret, 1500);
const checks: { name: string; ok: boolean; detail: string }[] = [];

function check(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail });
}

try {
  await receiver.start();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const baseUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

  const srcCode = `chaos_src_${runId}`;
  const dstCode = `chaos_dst_${runId}`;
  const createResponse = await fetch(`${baseUrl}/v1/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: srcCode, currency: 'USD' }),
  });
  const source = (await createResponse.json()) as { id: string };
  const destinationResponse = await fetch(`${baseUrl}/v1/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: dstCode, currency: 'USD' }),
  });
  const destination = (await destinationResponse.json()) as { id: string };
  await fundAccount(pool, { code: srcCode, amountMinor: parseMajorToMinor('20.00', 'USD'), currency: 'USD' });

  const windowStart = new Date().toISOString();
  const amountMinor = 1000;
  const transferResponse = await fetch(`${baseUrl}/v1/transfers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': `chaos_${runId}` },
    body: JSON.stringify({
      from_account_id: source.id,
      to_account_id: destination.id,
      amount_minor: amountMinor,
      currency: 'USD',
      description: 'chaos demo',
    }),
  });
  const transfer = (await transferResponse.json()) as { id: string };
  if (transferResponse.status !== 201) throw new Error(`transfer failed: ${JSON.stringify(transfer)}`);

  const dispatch = await dispatchDueEvents(pool, {
    webhookUrl: receiver.url,
    secret: config.webhookSecret,
    timeoutMs: 300,
    baseDelayMs: 10,
    maxAttempts: 6,
    batchSize: 5,
    maxDurationMs: 30_000,
    aggregateId: transfer.id,
  });

  const outbox = await outboxStatus(pool, { aggregateId: transfer.id });
  const outcomes = outbox.deliveries.map((delivery) => delivery.outcome);

  await pool.query(
    `INSERT INTO provider_events (provider_event_id, transfer_id, amount_minor, currency, occurred_at)
     VALUES ($1, $2, $3, 'USD', now())`,
    [`chaos_prov_${runId}`, transfer.id, amountMinor],
  );
  const report = await reconcile(pool, { from: windowStart });

  check('every delivery attempt carried a valid HMAC signature', receiver.attempts.every((a) => a.signature_valid), `${receiver.attempts.length} attempts`);
  check('four attempts: 500, timeout, lost response, success', outcomes.join(',') === 'http_error,timeout,connection_error,succeeded', outcomes.join(','));
  check('outbox marked the event delivered exactly once', outbox.delivered === 1 && outbox.pending === 0, `delivered=${outbox.delivered} pending=${outbox.pending}`);
  check('receiver applied the effect exactly once', receiver.effects.size === 1, `unique_events=${receiver.effects.size}`);
  check('receiver effect equals the ledger transfer', receiver.totalEffectsMinor === amountMinor, `${receiver.totalEffectsMinor} minor units`);
  check('ledger reconciles against the provider feed', report.ok && report.totals.matched === 1, `matched=${report.totals.matched} difference=${report.totals.difference_minor}`);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const payload = {
    run_id: runId,
    generated_at: new Date().toISOString(),
    transfer_id: transfer.id,
    amount_minor: amountMinor,
    attempts: receiver.attempts,
    delivery_outcomes: outcomes,
    receiver_unique_events: receiver.effects.size,
    receiver_total_effects_minor: receiver.totalEffectsMinor,
    outbox: {
      delivered: outbox.delivered,
      pending: outbox.pending,
      exhausted: outbox.exhausted,
      deliveries: outbox.deliveries,
    },
    dispatch_summary: {
      claimed: dispatch.claimed,
      delivered: dispatch.delivered,
      failed: dispatch.failed,
      exhausted: dispatch.exhausted,
    },
    reconciliation: report.totals,
    checks,
    ok: checks.every((entry) => entry.ok),
  };

  await mkdir(join(root, 'reports'), { recursive: true });
  await writeFile(join(root, 'reports', `webhook-chaos-${stamp}.json`), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');

  const markdown = [
    '# Webhook chaos report',
    '',
    `Run \`${runId}\` at ${payload.generated_at}. One transfer of ${amountMinor} minor units, delivered to a receiver that deliberately fails.`,
    '',
    '| Attempt | Outcome recorded by the outbox | HTTP status | Duration (ms) | Receiver signature valid |',
    '| --- | --- | --- | --- | --- |',
    ...outbox.deliveries.map((delivery) => {
      const attempt = outbox.attempts_by_event[0] ? receiver.attempts.find((entry) => entry.attempt === delivery.attempt) : undefined;
      return `| ${delivery.attempt} | ${delivery.outcome} | ${delivery.http_status ?? 'none'} | ${delivery.duration_ms} | ${attempt?.signature_valid ?? true} |`;
    }),
    '',
    `Receiver applied ${receiver.effects.size} unique event(s), total ${receiver.totalEffectsMinor} minor units. Ledger transfer amount: ${amountMinor} minor units.`,
    '',
    `Reconciliation after chaos: matched ${report.totals.matched}, missing_in_feed ${report.totals.missing_in_feed}, missing_in_ledger ${report.totals.missing_in_ledger}, duplicated ${report.totals.duplicated}, difference ${report.totals.difference_minor} minor units.`,
    '',
    `Verdict: ${payload.ok ? 'all checks passed' : 'CHECKS FAILED'}.`,
    '',
  ].join('\n');
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'webhook-chaos-report.md'), markdown, 'utf8');

  // Reuse the shared report renderer so the reconciliation document is produced
  // by the same code path the CLI uses.
  await writeReport(report, {
    reportsDir: join(root, 'reports'),
    markdownPath: join(root, 'docs', 'chaos-reconciliation.md'),
    stamp: `chaos-${stamp}`,
  });

  console.log(JSON.stringify(payload, null, 2));
  console.log('\nMarkdown: docs/webhook-chaos-report.md');
  console.log(`Reconciliation markdown: docs/chaos-reconciliation.md (${renderMarkdown(report).split('\n').length} lines)`);
  if (!payload.ok) process.exitCode = 1;
} catch (error) {
  console.error('chaos run failed:', error);
  process.exitCode = 1;
} finally {
  await app.close();
  await receiver.stop();
  await pool.end();
}
