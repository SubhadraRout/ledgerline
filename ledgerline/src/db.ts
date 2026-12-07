import pg from 'pg';
import { ApiError, isPgSerializationFailure } from './errors.js';

export type { Pool, PoolClient, QueryResult } from 'pg';

export interface PoolOptions {
  max?: number;
  connectionTimeoutMillis?: number;
  idleTimeoutMillis?: number;
}

export function createPool(connectionString: string, options: PoolOptions = {}): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max: options.max ?? 20,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5000,
    idleTimeoutMillis: options.idleTimeoutMillis ?? 30_000,
    application_name: 'ledgerline',
  });
  pool.on('error', (error) => {
    // An idle client error must never crash the process; the pool replaces it.
    console.error('postgres pool error', error.message);
  });
  return pool;
}

export interface TransactionResult<T> {
  value: T;
  retries: number;
}

/**
 * Run a function inside a SERIALIZABLE transaction, retrying the whole block on
 * serialization failure (40001) or deadlock (40P01) with bounded exponential
 * backoff plus jitter.
 *
 * SERIALIZABLE is chosen because correctness must not depend on every future
 * code path remembering a lock ordering. PostgreSQL's SSI aborts one of any two
 * conflicting transactions; we retry that one. Row-level locks would be faster
 * under contention but make correctness a property of discipline rather than of
 * the database.
 */
export async function runSerializable<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
  options: { maxRetries?: number; label?: string; onRetry?: (error: unknown, attempt: number) => void } = {},
): Promise<TransactionResult<T>> {
  const maxRetries = options.maxRetries ?? 8;
  const label = options.label ?? 'transaction';

  for (let attempt = 0; ; attempt += 1) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      const value = await fn(client);
      await client.query('COMMIT');
      return { value, retries: attempt };
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // The connection may already be broken; releasing it is enough.
      }
      if (isPgSerializationFailure(error)) {
        if (attempt < maxRetries) {
          // Full-jitter exponential backoff: a hundred transactions retrying in
          // lockstep would keep colliding, so the delay is randomised across
          // the whole window instead of merely nudged by a few milliseconds.
          const ceilingMs = Math.min(500, 5 * 2 ** attempt);
          const backoffMs = Math.floor(Math.random() * ceilingMs);
          options.onRetry?.(error, attempt + 1);
          await new Promise((resolve) => setTimeout(resolve, backoffMs));
          continue;
        }
        // Exhausted the retry budget: tell the caller to retry, never pretend
        // the transaction may have succeeded.
        throw new ApiError(
          503,
          'serialization_conflict',
          `${label} could not be serialised after ${attempt + 1} attempts; retry the request`,
          { attempts: attempt + 1 },
        );
      }
      throw error;
    } finally {
      client.release();
    }
  }
}

export async function withTransaction<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
  isolation: 'read committed' | 'repeatable read' | 'serializable' = 'read committed',
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(`BEGIN ISOLATION LEVEL ${isolation.toUpperCase()}`);
    const value = await fn(client);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function ping(pool: pg.Pool): Promise<number> {
  const start = performance.now();
  await pool.query('SELECT 1');
  return Math.round((performance.now() - start) * 100) / 100;
}
