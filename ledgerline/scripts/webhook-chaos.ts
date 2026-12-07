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

  // -------------------------------------------------------------------------
  // Phase 2: the events added with holds, captures, refunds and reversals.
  // Each event is dispatched on its own so the receiver's attempt counter walks
  // the full 500 -> timeout -> lost response -> success sequence per event.
  // -------------------------------------------------------------------------
  async function createAccount(code: string): Promise<{ id: string }> {
    const response = await fetch(`${baseUrl}/v1/accounts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, currency: 'USD' }),
    });
    const body = (await response.json()) as { id: string };
    if (response.status !== 201) throw new Error(`account create failed: ${JSON.stringify(body)}`);
    return body;
  }

  async function post(path: string, key: string, body?: unknown): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { 'idempotency-key': `${key}_${runId}` };
    // An empty body with a JSON content-type is rejected by Fastify, so only
    // advertise JSON when there is something to send (void and reversal take no
    // body).
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const parsed = (await response.json()) as Record<string, unknown>;
    if (response.status >= 300) throw new Error(`${path} failed: ${JSON.stringify(parsed)}`);
    return parsed;
  }

  const payerCode = `chaos_payer_${runId}`;
  const merchantCode = `chaos_merchant_${runId}`;
  const payer = await createAccount(payerCode);
  const merchant = await createAccount(merchantCode);
  await fundAccount(pool, { code: payerCode, amountMinor: parseMajorToMinor('50.00', 'USD'), currency: 'USD' });

  const authorization = await post('/v1/authorizations', 'chaos_auth', {
    account_id: payer.id,
    merchant_account_id: merchant.id,
    amount_minor: 3000,
    currency: 'USD',
    description: 'chaos hold',
  });
  const authorizationId = String(authorization.id);
  await post(`/v1/authorizations/${authorizationId}/captures`, 'chaos_capture', { amount_minor: 1000 });
  await post(`/v1/authorizations/${authorizationId}/void`, 'chaos_void');

  const refundedTransfer = await post('/v1/transfers', 'chaos_refund_tr', {
    from_account_id: payer.id,
    to_account_id: merchant.id,
    amount_minor: 1000,
    currency: 'USD',
  });
  const refundedTransferId = String(refundedTransfer.id);
  await post(`/v1/transfers/${refundedTransferId}/refunds`, 'chaos_refund', {
    amount_minor: 400,
    reason: 'chaos refund',
  });

  const reversedTransfer = await post('/v1/transfers', 'chaos_reversal_tr', {
    from_account_id: payer.id,
    to_account_id: merchant.id,
    amount_minor: 500,
    currency: 'USD',
  });
  const reversedTransferId = String(reversedTransfer.id);
  await post(`/v1/transfers/${reversedTransferId}/reversal`, 'chaos_reversal');

  interface PaymentEventResult {
    event_type: string;
    event_id: string;
    attempt_numbers: number[];
    outcomes: string[];
    http_statuses: (number | null)[];
    signature_valid: boolean;
    delivered: boolean;
    effect_minor: number | null;
  }

  const targets = [
    { type: 'authorization.held', aggregateId: authorizationId },
    { type: 'authorization.captured', aggregateId: authorizationId },
    { type: 'authorization.voided', aggregateId: authorizationId },
    { type: 'transfer.refunded', aggregateId: refundedTransferId },
    { type: 'transfer.reversed', aggregateId: reversedTransferId },
  ];
  const paymentEvents: PaymentEventResult[] = [];

  for (const target of targets) {
    const { rows } = await pool.query<{ event_id: string }>(
      `SELECT event_id FROM outbox_events
        WHERE aggregate_id = $1 AND event_type = $2
        ORDER BY id LIMIT 1`,
      [target.aggregateId, target.type],
    );
    const eventId = rows[0]?.event_id;
    if (!eventId) throw new Error(`missing outbox event ${target.type}`);

    await dispatchDueEvents(pool, {
      webhookUrl: receiver.url,
      secret: config.webhookSecret,
      timeoutMs: 300,
      baseDelayMs: 10,
      maxAttempts: 6,
      batchSize: 2,
      maxDurationMs: 20_000,
      eventIds: [eventId],
    });

    const { rows: outboxRows } = await pool.query<{ delivered_at: Date | null }>(
      'SELECT delivered_at FROM outbox_events WHERE event_id = $1',
      [eventId],
    );
    const { rows: deliveries } = await pool.query<{ outcome: string; http_status: number | null }>(
      'SELECT outcome, http_status FROM webhook_deliveries WHERE event_id = $1 ORDER BY attempt',
      [eventId],
    );
    const attempts = receiver.attempts.filter((attempt) => attempt.event_id === eventId);

    paymentEvents.push({
      event_type: target.type,
      event_id: eventId,
      attempt_numbers: attempts.map((attempt) => attempt.attempt),
      outcomes: deliveries.map((delivery) => delivery.outcome),
      http_statuses: deliveries.map((delivery) => delivery.http_status),
      signature_valid: attempts.every((attempt) => attempt.signature_valid),
      delivered: (outboxRows[0]?.delivered_at ?? null) !== null,
      effect_minor: receiver.effects.get(eventId) ?? null,
    });
  }

  const paymentChaosOk = paymentEvents.every(
    (event) =>
      event.signature_valid &&
      event.attempt_numbers.join(',') === '1,2,3,4' &&
      event.outcomes.join(',') === 'http_error,timeout,connection_error,succeeded' &&
      event.delivered &&
      event.effect_minor !== null,
  );
  check(
    'new event types delivered through 500, timeout, lost response and success with valid signatures',
    paymentChaosOk,
    paymentEvents.map((event) => `${event.event_type}:${event.outcomes.join('|')}`).join(' ; '),
  );

  // Forced duplicate delivery of the refund event: the receiver must dedupe by
  // event id, so the applied effects cannot grow.
  const refundEvent = paymentEvents.find((event) => event.event_type === 'transfer.refunded')!;
  const effectsBeforeReplay = receiver.totalEffectsMinor;
  receiver.setMode('always_ok');
  await pool.query(
    `UPDATE outbox_events SET delivered_at = NULL, attempts = 0, available_at = now()
      WHERE event_id = $1`,
    [refundEvent.event_id],
  );
  const replay = await dispatchDueEvents(pool, {
    webhookUrl: receiver.url,
    secret: config.webhookSecret,
    timeoutMs: 500,
    baseDelayMs: 10,
    maxAttempts: 3,
    batchSize: 2,
    maxDurationMs: 10_000,
    eventIds: [refundEvent.event_id],
  });
  const duplicateDeduped =
    replay.delivered === 1 && receiver.totalEffectsMinor === effectsBeforeReplay;
  check(
    'a forced duplicate delivery of transfer.refunded did not apply it twice',
    duplicateDeduped,
    `effects ${effectsBeforeReplay} -> ${receiver.totalEffectsMinor}; redelivered=${replay.delivered}`,
  );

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
    payments_phase: {
      description:
        'Each event was dispatched alone so its own attempt counter walked 500, timeout, lost response and success.',
      events: paymentEvents,
      duplicate_delivery_deduped: duplicateDeduped,
    },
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
    `Receiver applied ${receiver.effects.size} unique event(s) across both phases, total ${receiver.totalEffectsMinor} minor units. The phase-1 transfer was ${amountMinor} minor units; the rest are the hold, capture, refund and reversal events below.`,
    '',
    `Reconciliation after chaos: matched ${report.totals.matched}, missing_in_feed ${report.totals.missing_in_feed}, missing_in_ledger ${report.totals.missing_in_ledger}, duplicated ${report.totals.duplicated}, difference ${report.totals.difference_minor} minor units.`,
    '',
    '## Events added with holds, captures, refunds and reversals',
    '',
    'Each event below was dispatched on its own, so its own attempt counter walked the hostile receiver: attempt 1 returned 500, attempt 2 timed out, attempt 3 applied the effect and then destroyed the socket, attempt 4 succeeded.',
    '',
    '| Event type | Attempts | Outcomes | HTTP statuses | Signature valid | Receiver effect (minor) | Outbox delivered |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...paymentEvents.map(
      (event) =>
        `| ${event.event_type} | ${event.attempt_numbers.join(', ')} | ${event.outcomes.join(', ')} | ${event.http_statuses.map((status) => status ?? 'none').join(', ')} | ${event.signature_valid} | ${event.effect_minor ?? 'none'} | ${event.delivered} |`,
    ),
    '',
    `A forced duplicate delivery of \`transfer.refunded\` left the receiver's applied total at ${receiver.totalEffectsMinor} minor units (deduped by event id), so delivery is at-least-once and the effect stays exactly-once.`,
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
