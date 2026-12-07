import { randomUUID } from 'node:crypto';
import type pg from 'pg';

export interface OutboxEventInput {
  eventType: string;
  /** Usually the id of the transfer or authorization the event is about. */
  aggregateId: string;
  data: Record<string, unknown>;
  occurredAt?: Date;
}

export interface EmittedEvent {
  eventId: string;
  payload: Record<string, unknown>;
}

/**
 * Write one event into the transactional outbox. Pass the transaction client so
 * the event exists if and only if the money movement commits — the same
 * guarantee the transfer path relies on.
 */
export async function emitOutboxEvent(
  client: pg.PoolClient | pg.Pool,
  input: OutboxEventInput,
): Promise<EmittedEvent> {
  const eventId = randomUUID();
  const payload = {
    id: eventId,
    type: input.eventType,
    created_at: (input.occurredAt ?? new Date()).toISOString(),
    data: input.data,
  };
  await client.query(
    `INSERT INTO outbox_events (event_id, event_type, aggregate_id, payload)
     VALUES ($1, $2, $3, $4)`,
    [eventId, input.eventType, input.aggregateId, JSON.stringify(payload)],
  );
  return { eventId, payload };
}
