import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dispatchDueEvents, outboxStatus } from '../src/outbox.js';
import { ChaosReceiver } from '../scripts/chaos-receiver.js';
import {
  createAccountViaApi,
  fundViaService,
  postJson,
  postTransfer,
  startTestApp,
  uniqueCode,
  type TestContext,
} from './helpers.js';

const SECRET = 'whsec_chaos_payments_secret';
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

interface OutboxRow {
  event_id: string;
  event_type: string;
}

async function eventsFor(aggregateId: string, types: string[]): Promise<OutboxRow[]> {
  const { rows } = await ctx.pool.query<OutboxRow>(
    `SELECT event_id, event_type FROM outbox_events
      WHERE aggregate_id = $1 AND event_type = ANY($2::text[])
      ORDER BY id`,
    [aggregateId, types],
  );
  return rows;
}

async function eventLog(eventId: string): Promise<{
  attempts: number;
  delivered: boolean;
  outcomes: string[];
  deliveredAt: string | null;
}> {
  const { rows } = await ctx.pool.query<{ attempts: number; delivered_at: Date | null }>(
    'SELECT attempts, delivered_at FROM outbox_events WHERE event_id = $1',
    [eventId],
  );
  const { rows: deliveries } = await ctx.pool.query<{ outcome: string }>(
    'SELECT outcome FROM webhook_deliveries WHERE event_id = $1 ORDER BY attempt',
    [eventId],
  );
  return {
    attempts: rows[0]?.attempts ?? 0,
    delivered: Boolean(rows[0]?.delivered_at),
    outcomes: deliveries.map((row) => row.outcome),
    deliveredAt: rows[0]?.delivered_at ? rows[0].delivered_at.toISOString() : null,
  };
}

async function dispatchEvents(eventIds: string[]) {
  return dispatchDueEvents(ctx.pool, {
    webhookUrl: receiver.url,
    secret: SECRET,
    timeoutMs: 300,
    baseDelayMs: 10,
    maxAttempts: 6,
    batchSize: 5,
    maxDurationMs: 30_000,
    eventIds,
  });
}

/**
 * Assert the properties that make a delivery real rather than merely recorded:
 * the receiver was actually called four times with a valid signature each time,
 * every attempt landed in the delivery log, and the receiver's effect exists
 * once even though attempts 3 and 4 both applied it.
 */
async function expectDeliveredThroughChaos(eventId: string, expectedAmountMinor: number) {
  const attemptsAtReceiver = receiver.attempts.filter((attempt) => attempt.event_id === eventId);
  expect(attemptsAtReceiver.map((attempt) => attempt.attempt)).toEqual([1, 2, 3, 4]);
  expect(attemptsAtReceiver.every((attempt) => attempt.signature_valid)).toBe(true);

  const log = await eventLog(eventId);
  expect(log.outcomes).toEqual(['http_error', 'timeout', 'connection_error', 'succeeded']);
  expect(log.attempts).toBe(4);
  expect(log.delivered).toBe(true);
  expect(log.deliveredAt).not.toBeNull();

  expect(receiver.effects.get(eventId)).toBe(expectedAmountMinor);
}

describe('webhook delivery for authorization lifecycle events', () => {
  it('delivers held, captured and voided events exactly once each through failures', async () => {
    const payerCode = uniqueCode('hook_payer');
    const payer = await createAccountViaApi(ctx.baseUrl, { code: payerCode });
    const merchant = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('hook_merch') });
    await fundViaService(ctx.pool, payerCode, '50.00');

    const authorization = await postJson<{ id?: string }>(
      ctx.baseUrl,
      '/v1/authorizations',
      {
        account_id: payer.id,
        merchant_account_id: merchant.id,
        amount_minor: 3000,
        currency: 'USD',
        description: 'hold for chaos delivery',
      },
      `hook_${randomUUID()}`,
    );
    expect(authorization.status).toBe(201);
    const authorizationId = authorization.body.id!;

    const capture = await postJson<{ authorization?: { id: string } }>(
      ctx.baseUrl,
      `/v1/authorizations/${authorizationId}/captures`,
      { amount_minor: 1000 },
      `hook_${randomUUID()}`,
    );
    expect(capture.status).toBe(201);

    const voided = await postJson<{ status?: string }>(
      ctx.baseUrl,
      `/v1/authorizations/${authorizationId}/void`,
      {},
      `hook_${randomUUID()}`,
    );
    expect(voided.status).toBe(200);

    const events = await eventsFor(authorizationId, [
      'authorization.held',
      'authorization.captured',
      'authorization.voided',
    ]);
    expect(events.map((event) => event.event_type)).toEqual([
      'authorization.held',
      'authorization.captured',
      'authorization.voided',
    ]);

    const before = receiver.effects.size;
    const summary = await dispatchEvents(events.map((event) => event.event_id));

    console.log(
      JSON.stringify({
        scenario: 'authorization lifecycle webhooks through chaos',
        events: events.map((event) => event.event_type),
        claimed: summary.claimed,
        delivered: summary.delivered,
        failed: summary.failed,
        attempts_at_receiver: receiver.attempts.filter((attempt) =>
          events.some((event) => event.event_id === attempt.event_id),
        ).length,
        effects: receiver.effects.size - before,
      }),
    );

    expect(summary.delivered).toBe(3);
    expect(summary.exhausted).toBe(0);
    expect(summary.failed).toBe(9);

    // Every event's final attempt reached the receiver, and the outbox agrees.
    expect(receiver.effects.size - before).toBe(3);
    await expectDeliveredThroughChaos(events[0]!.event_id, 3000);
    await expectDeliveredThroughChaos(events[1]!.event_id, 1000);
    // authorization.voided reports released_minor, not amount_minor, so the
    // receiver records the event with a zero effect amount.
    await expectDeliveredThroughChaos(events[2]!.event_id, 0);

    const status = await outboxStatus(ctx.pool, { aggregateId: authorizationId });
    expect(status.total).toBe(3);
    expect(status.delivered).toBe(3);
    expect(status.pending).toBe(0);
    expect(status.exhausted).toBe(0);
  });
});

describe('webhook delivery for refund and reversal events', () => {
  it('delivers transfer.refunded and transfer.reversed exactly once each', async () => {
    const code = uniqueCode('hook_src');
    const from = await createAccountViaApi(ctx.baseUrl, { code });
    const to = await createAccountViaApi(ctx.baseUrl, { code: uniqueCode('hook_dst') });
    await fundViaService(ctx.pool, code, '20.00');

    const refundedTransfer = await postTransfer(
      ctx.baseUrl,
      { from_account_id: from.id, to_account_id: to.id, amount_minor: 1000 },
      `hook_${randomUUID()}`,
    );
    expect(refundedTransfer.status).toBe(201);
    const refund = await postJson<{ id?: string; amount_minor?: number }>(
      ctx.baseUrl,
      `/v1/transfers/${refundedTransfer.body.id}/refunds`,
      { amount_minor: 400, reason: 'partial return' },
      `hook_${randomUUID()}`,
    );
    expect(refund.status).toBe(201);

    const reversedTransfer = await postTransfer(
      ctx.baseUrl,
      { from_account_id: from.id, to_account_id: to.id, amount_minor: 500 },
      `hook_${randomUUID()}`,
    );
    expect(reversedTransfer.status).toBe(201);
    const reversal = await postJson<{ id?: string }>(
      ctx.baseUrl,
      `/v1/transfers/${reversedTransfer.body.id}/reversal`,
      {},
      `hook_${randomUUID()}`,
    );
    expect(reversal.status).toBe(201);

    const refundEvent = (await eventsFor(refundedTransfer.body.id!, ['transfer.refunded']))[0]!;
    const reversalEvent = (await eventsFor(reversedTransfer.body.id!, ['transfer.reversed']))[0]!;
    expect(refundEvent).toBeDefined();
    expect(reversalEvent).toBeDefined();

    const before = receiver.effects.size;
    const summary = await dispatchEvents([refundEvent.event_id, reversalEvent.event_id]);

    console.log(
      JSON.stringify({
        scenario: 'refund and reversal webhooks through chaos',
        events: [refundEvent.event_type, reversalEvent.event_type],
        claimed: summary.claimed,
        delivered: summary.delivered,
        failed: summary.failed,
        effects: receiver.effects.size - before,
      }),
    );

    expect(summary.delivered).toBe(2);
    expect(summary.failed).toBe(6);
    expect(receiver.effects.size - before).toBe(2);
    await expectDeliveredThroughChaos(refundEvent.event_id, 400);
    await expectDeliveredThroughChaos(reversalEvent.event_id, 500);

    // A forced duplicate delivery must not apply the refund twice.
    const effectsBeforeReplay = receiver.totalEffectsMinor;
    await ctx.pool.query(
      `UPDATE outbox_events SET delivered_at = NULL, attempts = 0, available_at = now()
        WHERE event_id = $1`,
      [refundEvent.event_id],
    );
    receiver.setMode('always_ok');
    const replay = await dispatchDueEvents(ctx.pool, {
      webhookUrl: receiver.url,
      secret: SECRET,
      timeoutMs: 500,
      baseDelayMs: 10,
      maxAttempts: 3,
      batchSize: 2,
      maxDurationMs: 10_000,
      eventIds: [refundEvent.event_id],
    });
    expect(replay.delivered).toBe(1);
    expect(receiver.totalEffectsMinor).toBe(effectsBeforeReplay);
    expect(receiver.effects.size).toBe(before + 2);
  });
});
