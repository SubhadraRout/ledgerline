import { createHmac, timingSafeEqual } from 'node:crypto';
import type pg from 'pg';
import { config } from './config.js';

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface WebhookSignatureInput {
  secret: string;
  timestamp: number;
  rawBody: string;
}

/**
 * Stripe-style signature: `t=<unix seconds>,v1=<hex hmac>`, where the HMAC is
 * computed over "<timestamp>.<raw body>". Including the timestamp lets the
 * receiver reject replays outside a tolerance window.
 */
export function signPayload({ secret, timestamp, rawBody }: WebhookSignatureInput): string {
  const mac = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `t=${timestamp},v1=${mac}`;
}

export interface VerifyOptions {
  secret: string;
  header: string | null;
  rawBody: string;
  toleranceSeconds?: number;
  nowSeconds?: number;
}

export function verifySignature({
  secret,
  header,
  rawBody,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
}: VerifyOptions): { valid: boolean; reason?: string } {
  if (!header) return { valid: false, reason: 'missing signature header' };
  const parts = new Map(
    header.split(',').map((part) => {
      const [k, v] = part.split('=', 2);
      return [k?.trim() ?? '', v?.trim() ?? ''] as [string, string];
    }),
  );
  const timestampRaw = parts.get('t');
  const signature = parts.get('v1');
  if (!timestampRaw || !signature) return { valid: false, reason: 'malformed signature header' };
  const timestamp = Number(timestampRaw);
  if (!Number.isFinite(timestamp)) return { valid: false, reason: 'invalid timestamp' };
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { valid: false, reason: 'timestamp outside tolerance' };
  }
  const expected = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const actualBuffer = Buffer.from(signature, 'utf8');
  if (expectedBuffer.length !== actualBuffer.length) return { valid: false, reason: 'signature mismatch' };
  return timingSafeEqual(expectedBuffer, actualBuffer)
    ? { valid: true }
    : { valid: false, reason: 'signature mismatch' };
}

export interface OutboxEvent {
  outbox_id: string;
  event_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  attempts: number;
}

export interface DeliveryRecord {
  event_id: string;
  attempt: number;
  outcome: 'succeeded' | 'http_error' | 'timeout' | 'connection_error';
  http_status: number | null;
  error: string | null;
  duration_ms: number;
}

export interface DispatchSummary {
  claimed: number;
  delivered: number;
  failed: number;
  exhausted: number;
  attempts: number;
  batches: number;
  deliveries: DeliveryRecord[];
}

export interface DispatchOptions {
  webhookUrl?: string;
  secret?: string;
  timeoutMs?: number;
  baseDelayMs?: number;
  maxAttempts?: number;
  batchSize?: number;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  /** Stop once every due event is delivered or exhausted, or this elapses. */
  maxDurationMs?: number;
  maxBackoffMs?: number;
  /** Restrict delivery to the events of one aggregate (used by the chaos script and tests). */
  aggregateId?: string;
  /** Restrict delivery to specific event ids; takes precedence alongside aggregateId. */
  eventIds?: string[];
  now?: () => number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Claim up to `batchSize` due events, lease them (so two dispatchers cannot
 * deliver the same attempt), then deliver each one outside the transaction.
 * Delivery is at-least-once; the receiver-side dedupe key makes the effect
 * exactly-once (see the chaos test and README).
 */
export async function dispatchDueEvents(
  pool: pg.Pool,
  options: DispatchOptions = {},
): Promise<DispatchSummary> {
  const webhookUrl = options.webhookUrl ?? config.webhookUrl;
  const secret = options.secret ?? config.webhookSecret;
  const timeoutMs = options.timeoutMs ?? config.webhookTimeoutMs;
  const baseDelayMs = options.baseDelayMs ?? config.webhookBaseDelayMs;
  const maxAttempts = options.maxAttempts ?? config.webhookMaxAttempts;
  const batchSize = options.batchSize ?? config.outboxBatchSize;
  const maxBackoffMs = options.maxBackoffMs ?? 60_000;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const maxDurationMs = options.maxDurationMs ?? 60_000;
  const aggregateId = options.aggregateId ?? null;
  const eventIds = options.eventIds && options.eventIds.length > 0 ? options.eventIds : null;
  const now = options.now ?? Date.now;

  const summary: DispatchSummary = {
    claimed: 0,
    delivered: 0,
    failed: 0,
    exhausted: 0,
    attempts: 0,
    batches: 0,
    deliveries: [],
  };
  const deadline = now() + maxDurationMs;

  for (;;) {
    if (now() >= deadline) break;
    summary.batches += 1;

    const leaseSeconds = Math.max(1, Math.ceil((timeoutMs / 1000) * 2) + 1);
    const claim = await pool.query<OutboxEvent>(
      `UPDATE outbox_events o
          SET attempts = o.attempts + 1,
              available_at = now() + make_interval(secs => $3)
         FROM (
           SELECT id FROM outbox_events
            WHERE delivered_at IS NULL
              AND available_at <= now()
              AND attempts < $1
              AND ($4::uuid IS NULL OR aggregate_id = $4)
              AND ($5::uuid[] IS NULL OR event_id = ANY($5::uuid[]))
            ORDER BY id
            LIMIT $2
            FOR UPDATE SKIP LOCKED
         ) due
        WHERE o.id = due.id
        RETURNING o.id::text AS outbox_id, o.event_id, o.event_type, o.payload, o.attempts`,
      [maxAttempts, batchSize, leaseSeconds, aggregateId, eventIds],
    );

    if (claim.rows.length === 0) {
      const { rows } = await pool.query<{ pending: string }>(
        `SELECT count(*)::text AS pending FROM outbox_events
          WHERE delivered_at IS NULL AND attempts < $1
            AND ($2::uuid IS NULL OR aggregate_id = $2)
            AND ($3::uuid[] IS NULL OR event_id = ANY($3::uuid[]))`,
        [maxAttempts, aggregateId, eventIds],
      );
      if (Number(rows[0]?.pending ?? '0') === 0) break;
      await sleep(25);
      continue;
    }

    for (const event of claim.rows) {
      summary.claimed += 1;
      summary.attempts += 1;

      const rawBody = JSON.stringify(event.payload);
      const timestamp = Math.floor(now() / 1000);
      const signature = signPayload({ secret, timestamp, rawBody });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const started = now();

      let outcome: DeliveryRecord['outcome'];
      let httpStatus: number | null = null;
      let error: string | null = null;

      try {
        const response = await fetchImpl(webhookUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'user-agent': 'Ledgerline-Webhooks/1.0',
            'ledgerline-signature': signature,
            'ledgerline-event-id': event.event_id,
            'ledgerline-event-type': event.event_type,
            'ledgerline-delivery-attempt': String(event.attempts),
          },
          body: rawBody,
          signal: controller.signal,
        });
        httpStatus = response.status;
        // Drain the body so the socket is released even when we ignore it.
        await response.text().catch(() => undefined);
        outcome = response.ok ? 'succeeded' : 'http_error';
        if (!response.ok) error = `receiver responded ${response.status}`;
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : String(caught);
        outcome = controller.signal.aborted ? 'timeout' : 'connection_error';
        error = controller.signal.aborted ? `timed out after ${timeoutMs}ms` : message;
      } finally {
        clearTimeout(timer);
      }

      const durationMs = Math.max(0, Math.round(now() - started));
      await pool.query(
        `INSERT INTO webhook_deliveries (event_id, attempt, outcome, http_status, error, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (event_id, attempt) DO NOTHING`,
        [event.event_id, event.attempts, outcome, httpStatus, error, durationMs],
      );

      summary.deliveries.push({
        event_id: event.event_id,
        attempt: event.attempts,
        outcome,
        http_status: httpStatus,
        error,
        duration_ms: durationMs,
      });

      if (outcome === 'succeeded') {
        await pool.query(
          `UPDATE outbox_events
              SET delivered_at = now(), last_error = NULL
            WHERE event_id = $1 AND delivered_at IS NULL`,
          [event.event_id],
        );
        summary.delivered += 1;
        continue;
      }

      summary.failed += 1;
      const delayMs = Math.min(maxBackoffMs, baseDelayMs * 2 ** (event.attempts - 1));
      await pool.query(
        `UPDATE outbox_events
            SET last_error = $2,
                available_at = now() + make_interval(secs => $3)
          WHERE event_id = $1 AND delivered_at IS NULL`,
        [event.event_id, error, delayMs / 1000],
      );
      if (event.attempts >= maxAttempts) summary.exhausted += 1;
    }
  }

  return summary;
}

export interface OutboxStatus {
  total: number;
  pending: number;
  delivered: number;
  exhausted: number;
  attempts_by_event: { event_id: string; attempts: number; delivered_at: string | null; last_error: string | null }[];
  deliveries: {
    event_id: string;
    attempt: number;
    outcome: string;
    http_status: number | null;
    error: string | null;
    duration_ms: number;
  }[];
}

export async function outboxStatus(pool: pg.Pool, options: { aggregateId?: string } = {}): Promise<OutboxStatus> {
  const filter = options.aggregateId ? 'WHERE aggregate_id = $1' : '';
  const params = options.aggregateId ? [options.aggregateId] : [];
  const { rows: counts } = await pool.query<{
    total: string;
    pending: string;
    delivered: string;
    exhausted: string;
  }>(
    `SELECT count(*)::text AS total,
            count(*) FILTER (WHERE delivered_at IS NULL AND attempts < $${params.length + 1})::text AS pending,
            count(*) FILTER (WHERE delivered_at IS NOT NULL)::text AS delivered,
            count(*) FILTER (WHERE delivered_at IS NULL AND attempts >= $${params.length + 1})::text AS exhausted
       FROM outbox_events ${filter}`,
    [...params, config.webhookMaxAttempts],
  );
  const { rows: events } = await pool.query(
    `SELECT event_id, attempts, delivered_at, last_error FROM outbox_events ${filter} ORDER BY id`,
    params,
  );
  const { rows: deliveries } = await pool.query(
    `SELECT d.event_id, d.attempt, d.outcome, d.http_status, d.error, d.duration_ms
       FROM webhook_deliveries d
       JOIN outbox_events o ON o.event_id = d.event_id
       ${options.aggregateId ? 'WHERE o.aggregate_id = $1' : ''}
      ORDER BY d.id`,
    params,
  );
  return {
    total: Number(counts[0]?.total ?? '0'),
    pending: Number(counts[0]?.pending ?? '0'),
    delivered: Number(counts[0]?.delivered ?? '0'),
    exhausted: Number(counts[0]?.exhausted ?? '0'),
    attempts_by_event: events.map((row: { event_id: string; attempts: number; delivered_at: Date | null; last_error: string | null }) => ({
      event_id: row.event_id,
      attempts: row.attempts,
      delivered_at: row.delivered_at ? row.delivered_at.toISOString() : null,
      last_error: row.last_error,
    })),
    deliveries: deliveries.map((row: { event_id: string; attempt: number; outcome: string; http_status: number | null; error: string | null; duration_ms: number }) => ({
      event_id: row.event_id,
      attempt: row.attempt,
      outcome: row.outcome,
      http_status: row.http_status,
      error: row.error,
      duration_ms: row.duration_ms,
    })),
  };
}
