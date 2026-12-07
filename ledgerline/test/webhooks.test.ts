import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dispatchDueEvents, outboxStatus } from '../src/outbox.js';
import { reconcile } from '../src/reconcile.js';
import { ChaosReceiver } from '../scripts/chaos-receiver.js';
import {
  createAccountViaApi,
  fundViaService,
  getBalance,
  postTransfer,
  startTestApp,
  uniqueCode,
  type TestContext,
} from './helpers.js';

const SECRET = 'whsec_chaos_test_secret';
let ctx: TestContext;
let receiver: ChaosReceiver;

beforeAll(async () => {
  ctx = await startTestApp();
  receiver = new ChaosReceiver(SECRET, 1500);
  await receiver.start();
});

afterAll(async () => {
  await receiver.stop();
  await ctx.close();
});

describe('webhook outbox under chaos', () => {
  it('delivers one event exactly once across 500s, timeouts and a lost response', async () => {
    const code = uniqueCode('hook_src');
    const from = await createAccountViaApi(ctx.baseUrl, { code });
    const to = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('hook_dst') });
    await fundViaService(ctx.pool, code, '20.00');

    const windowStart = new Date().toISOString();
    const transfer = await postTransfer(
      ctx.baseUrl,
      { from_account_id: from.id, to_account_id: to.id, amount_minor: 1000, description: 'chaos' },
      `hook_${randomUUID()}`,
    );
    expect(transfer.status).toBe(201);
    const transferId = transfer.body.id!;

    const summary = await dispatchDueEvents(ctx.pool, {
      webhookUrl: receiver.url,
      secret: SECRET,
      timeoutMs: 300,
      baseDelayMs: 10,
      maxAttempts: 6,
      batchSize: 5,
      maxDurationMs: 30_000,
      aggregateId: transferId,
    });

    console.log(
      JSON.stringify({
        scenario: 'webhook chaos',
        attempts: receiver.attempts.length,
        attempt_numbers: receiver.attempts.map((attempt) => attempt.attempt),
        signature_valid: receiver.attempts.every((attempt) => attempt.signature_valid),
        deliveries_applied: receiver.effects.size,
        effects_minor: receiver.totalEffectsMinor,
        dispatch: {
          claimed: summary.claimed,
          delivered: summary.delivered,
          failed: summary.failed,
          exhausted: summary.exhausted,
          outcomes: summary.deliveries.map((delivery) => delivery.outcome),
        },
      }),
    );

    // Four delivery attempts: 500, timeout, processed-but-response-lost, 200.
    expect(receiver.attempts.map((attempt) => attempt.attempt)).toEqual([1, 2, 3, 4]);
    expect(receiver.attempts.every((attempt) => attempt.signature_valid)).toBe(true);
    expect(summary.delivered).toBe(1);
    expect(summary.failed).toBe(3);
    expect(summary.exhausted).toBe(0);
    expect(summary.deliveries.map((delivery) => delivery.outcome)).toEqual([
      'http_error',
      'timeout',
      'connection_error',
      'succeeded',
    ]);

    // The receiver applied the payment exactly once even though it was
    // delivered four times: dedupe on the event id makes the effect
    // exactly-once on top of at-least-once delivery.
    expect(receiver.effects.size).toBe(1);
    expect(receiver.totalEffectsMinor).toBe(1000);

    const status = await outboxStatus(ctx.pool, { aggregateId: transferId });
    expect(status.delivered).toBe(1);
    expect(status.pending).toBe(0);
    expect(status.exhausted).toBe(0);
    expect(status.deliveries.map((delivery) => delivery.outcome)).toEqual([
      'http_error',
      'timeout',
      'connection_error',
      'succeeded',
    ]);

    // The ledger and the receiver agree.
    const ledger = await ctx.pool.query<{ amount_minor: string }>(
      'SELECT amount_minor FROM transfers WHERE id = $1',
      [transferId],
    );
    expect(Number(ledger.rows[0]?.amount_minor)).toBe(receiver.totalEffectsMinor);
    expect((await getBalance(ctx.baseUrl, to.id)).balance_minor).toBe(1000);
    expect((await getBalance(ctx.baseUrl, from.id)).balance_minor).toBe(1000);

    // Reconcile the ledger against a provider feed that reports the same payment.
    await ctx.pool.query(
      `INSERT INTO provider_events (provider_event_id, transfer_id, amount_minor, currency, occurred_at)
       VALUES ($1, $2, 1000, 'USD', now())`,
      [`prov_${randomUUID()}`, transferId],
    );
    const report = await reconcile(ctx.pool, { from: windowStart });
    console.log(JSON.stringify({ scenario: 'reconcile after chaos', totals: report.totals, ok: report.ok }));
    expect(report.totals.matched).toBe(1);
    expect(report.totals.missing_in_feed).toBe(0);
    expect(report.totals.missing_in_ledger).toBe(0);
    expect(report.totals.difference_minor).toBe(0);
    expect(report.ok).toBe(true);

    // Force a duplicate delivery of the same event. The receiver must dedupe
    // and the effect must remain a single 1000 minor-unit payment.
    receiver.setMode('always_ok');
    await ctx.pool.query(
      `UPDATE outbox_events
          SET delivered_at = NULL, attempts = 0, available_at = now()
        WHERE aggregate_id = $1`,
      [transferId],
    );
    const replay = await dispatchDueEvents(ctx.pool, {
      webhookUrl: receiver.url,
      secret: SECRET,
      timeoutMs: 500,
      baseDelayMs: 10,
      maxAttempts: 3,
      batchSize: 5,
      maxDurationMs: 10_000,
      aggregateId: transferId,
    });
    expect(replay.delivered).toBe(1);
    expect(receiver.effects.size).toBe(1);
    expect(receiver.totalEffectsMinor).toBe(1000);
    expect((await getBalance(ctx.baseUrl, to.id)).balance_minor).toBe(1000);
  });
});
