import { createHash } from 'node:crypto';
import type pg from 'pg';

/** Deterministic JSON so the same logical body always hashes identically. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

export function hashRequest(body: unknown): string {
  return createHash('sha256').update(stableStringify(body)).digest('hex');
}

export type IdempotencyClaim =
  | { kind: 'claimed' }
  | { kind: 'replay'; statusCode: number; body: unknown; resourceId: string | null }
  | { kind: 'conflict'; reason: 'request_mismatch' | 'in_progress' };

export interface StoredResponse {
  statusCode: number;
  body: unknown;
  resourceId?: string | null;
}

interface IdempotencyRow {
  request_hash: string;
  state: 'in_progress' | 'completed';
  status_code: number | null;
  response_body: unknown;
  resource_id: string | null;
  age_ms: string;
}

export interface IdempotencyOptions {
  ttlHours: number;
  /** How long to wait for the winning request to finish before returning 409. */
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
  /** An in-progress row older than this is assumed orphaned and reclaimed. */
  staleAfterMs?: number;
  now?: () => number;
}

/**
 * Persisted per-route, per-key idempotency.
 *
 * Protocol:
 *   1. INSERT ... ON CONFLICT DO NOTHING claims the key. The claim commits on
 *      its own, before any money moves, so concurrent duplicates can see it.
 *   2. The winner runs the transfer and writes the final response in the SAME
 *      transaction as the money movement, so a stored response exists only if
 *      the transfer committed.
 *   3. Losers either replay the stored response, receive 409 when the request
 *      fingerprint differs, or wait briefly for the winner and then replay.
 */
export class IdempotencyStore {
  private readonly pool: pg.Pool;
  private readonly options: Required<Pick<IdempotencyOptions, 'ttlHours' | 'waitTimeoutMs' | 'pollIntervalMs' | 'staleAfterMs'>>;
  private readonly now: () => number;

  constructor(pool: pg.Pool, options: IdempotencyOptions) {
    this.pool = pool;
    this.options = {
      ttlHours: options.ttlHours,
      waitTimeoutMs: options.waitTimeoutMs ?? 5000,
      pollIntervalMs: options.pollIntervalMs ?? 25,
      staleAfterMs: options.staleAfterMs ?? 60_000,
    };
    this.now = options.now ?? Date.now;
  }

  async claim(route: string, key: string, requestHash: string): Promise<IdempotencyClaim> {
    const deadline = this.now() + this.options.waitTimeoutMs;

    for (;;) {
      const inserted = await this.pool.query(
        `INSERT INTO idempotency_keys (route, key, request_hash, state, expires_at)
         VALUES ($1, $2, $3, 'in_progress', now() + make_interval(hours => $4))
         ON CONFLICT (route, key) DO NOTHING
         RETURNING 1`,
        [route, key, requestHash, this.options.ttlHours],
      );
      if (inserted.rowCount === 1) return { kind: 'claimed' };

      const row = await this.read(route, key);
      if (!row) continue; // deleted between INSERT and SELECT: try to claim again

      if (row.request_hash !== requestHash) return { kind: 'conflict', reason: 'request_mismatch' };

      if (row.state === 'completed') {
        return {
          kind: 'replay',
          statusCode: row.status_code ?? 200,
          body: row.response_body,
          resourceId: row.resource_id,
        };
      }

      const ageMs = Number(row.age_ms);
      if (ageMs > this.options.staleAfterMs) {
        // The process that claimed this key died before completing. Take over.
        await this.pool.query(
          `DELETE FROM idempotency_keys
            WHERE route = $1 AND key = $2 AND state = 'in_progress'
              AND created_at < now() - make_interval(secs => $3)`,
          [route, key, this.options.staleAfterMs / 1000],
        );
        continue;
      }

      if (this.now() >= deadline) return { kind: 'conflict', reason: 'in_progress' };
      await new Promise((resolve) => setTimeout(resolve, this.options.pollIntervalMs));
    }
  }

  private async read(route: string, key: string): Promise<IdempotencyRow | null> {
    const { rows } = await this.pool.query<IdempotencyRow>(
      `SELECT request_hash, state, status_code, response_body, resource_id,
              (extract(epoch FROM (now() - created_at)) * 1000)::text AS age_ms
         FROM idempotency_keys
        WHERE route = $1 AND key = $2`,
      [route, key],
    );
    return rows[0] ?? null;
  }

  /**
   * Store the final response. Pass the transaction client that performed the
   * transfer so the record commits atomically with the money movement.
   */
  async complete(
    route: string,
    key: string,
    response: StoredResponse,
    client?: pg.PoolClient,
  ): Promise<void> {
    const runner = client ?? this.pool;
    const result = await runner.query(
      `UPDATE idempotency_keys
          SET state = 'completed', status_code = $3, response_body = $4,
              resource_id = $5, completed_at = now()
        WHERE route = $1 AND key = $2 AND state = 'in_progress'`,
      [route, key, response.statusCode, JSON.stringify(response.body), response.resourceId ?? null],
    );
    if (result.rowCount === 0 && !client) {
      // The TTL cleanup removed the row while the request was in flight. The
      // transfer is still committed; the next retry simply runs as new.
    }
  }

  /** Give the key back after an unexpected (5xx) failure so a retry can work. */
  async release(route: string, key: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM idempotency_keys WHERE route = $1 AND key = $2 AND state = 'in_progress'`,
      [route, key],
    );
  }

  async cleanupExpired(): Promise<number> {
    const { rowCount } = await this.pool.query(
      'DELETE FROM idempotency_keys WHERE expires_at <= now()',
    );
    return rowCount ?? 0;
  }
}
