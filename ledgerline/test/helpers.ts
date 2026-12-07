import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { testDatabaseUrl } from '../src/config.js';
import { createPool, type Pool } from '../src/db.js';
import { fundAccount } from '../src/funding.js';
import { parseMajorToMinor } from '../src/money.js';

export interface TestContext {
  app: FastifyInstance;
  pool: Pool;
  baseUrl: string;
  close: () => Promise<void>;
}

export function uniqueCode(prefix = 'acct'): string {
  return `${prefix}_${Date.now().toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
}

export async function startTestApp(): Promise<TestContext> {
  const pool = createPool(testDatabaseUrl(), { max: 30 });
  const app = buildApp({ pool, logger: false, serializationMaxRetries: 16 });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address() as AddressInfo;
  return {
    app,
    pool,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await app.close();
      await pool.end();
    },
  };
}

export interface AccountResponse {
  id: string;
  code: string;
  currency: string;
  balance_minor: number;
  overdraft_allowed_minor: number;
}

export async function createAccountViaApi(
  baseUrl: string,
  input: { code?: string; currency?: string; overdraftAllowedMinor?: number } = {},
): Promise<AccountResponse> {
  const response = await fetch(`${baseUrl}/v1/accounts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: input.code ?? uniqueCode('acct'),
      currency: input.currency ?? 'USD',
      ...(input.overdraftAllowedMinor !== undefined
        ? { overdraft_allowed_minor: input.overdraftAllowedMinor }
        : {}),
    }),
  });
  const body = (await response.json()) as AccountResponse;
  if (response.status !== 201) throw new Error(`account creation failed: ${JSON.stringify(body)}`);
  return body;
}

export interface JsonResponse<T> {
  status: number;
  body: T;
  headers: Headers;
}

/** POST JSON with an optional Idempotency-Key and return status, body and headers. */
export async function postJson<T>(
  baseUrl: string,
  path: string,
  body: unknown,
  idempotencyKey?: string,
): Promise<JsonResponse<T>> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as T, headers: response.headers };
}

export interface TransferResponse {
  status: number;
  body: {
    id?: string;
    amount_minor?: number;
    from_account_balance_minor?: number;
    to_account_balance_minor?: number;
    error?: { code: string; message: string };
  };
  headers: Headers;
}

export async function postTransfer(
  baseUrl: string,
  body: {
    from_account_id: string;
    to_account_id: string;
    amount_minor: number;
    currency?: string;
    description?: string;
    reference?: string;
  },
  idempotencyKey: string,
): Promise<TransferResponse> {
  const response = await fetch(`${baseUrl}/v1/transfers`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify({ currency: 'USD', ...body }),
  });
  const responseBody = (await response.json()) as TransferResponse['body'];
  return { status: response.status, body: responseBody, headers: response.headers };
}

export async function getBalance(
  baseUrl: string,
  accountId: string,
): Promise<{ balance_minor: number; code: string; currency: string }> {
  const response = await fetch(`${baseUrl}/v1/accounts/${accountId}/balance`);
  return (await response.json()) as { balance_minor: number; code: string; currency: string };
}

/** Fund an account through the real ledger path (external settlement -> account). */
export async function fundViaService(pool: Pool, code: string, major: string, currency = 'USD'): Promise<void> {
  await fundAccount(pool, { code, amountMinor: parseMajorToMinor(major, currency), currency });
}

export async function countTransfersFor(
  pool: Pool,
  fromAccountId: string,
  toAccountId: string,
): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM transfers WHERE from_account_id = $1 AND to_account_id = $2',
    [fromAccountId, toAccountId],
  );
  return Number(rows[0]?.count ?? '0');
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
