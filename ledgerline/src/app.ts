import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type pg from 'pg';
import {
  captureAuthorization,
  createAuthorization,
  DEFAULT_AUTHORIZATION_TTL_SECONDS,
  getAuthorization,
  voidAuthorization,
  type AuthorizationView,
  type CaptureResult,
} from './authorizations.js';
import { config } from './config.js';
import { ping, runSerializable } from './db.js';
import { ApiError } from './errors.js';
import { hashRequest, IdempotencyStore } from './idempotency.js';
import {
  createAccount,
  executeTransfer,
  getAccount,
  getTransfer,
  listEntries,
  type TransferView,
} from './ledger.js';
import { MAX_AMOUNT_MINOR, toAmountMinor, toJsonAmount } from './money.js';
import { refundTransfer, type RefundKind, type RefundView } from './refunds.js';

const UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

// Idempotency keys are scoped per route, so each money-moving endpoint gets its
// own route string. Reusing a key across two endpoints is therefore legal and
// cannot replay one endpoint's response from another.
const TRANSFERS_ROUTE = 'POST /v1/transfers';
const REFUNDS_ROUTE = 'POST /v1/transfers/:id/refunds';
const REVERSAL_ROUTE = 'POST /v1/transfers/:id/reversal';
const AUTHORIZATIONS_ROUTE = 'POST /v1/authorizations';
const CAPTURES_ROUTE = 'POST /v1/authorizations/:id/captures';
const VOID_ROUTE = 'POST /v1/authorizations/:id/void';

interface TransferBody {
  from_account_id: string;
  to_account_id: string;
  amount_minor: number;
  currency: string;
  description?: string;
  reference?: string;
}

interface AccountBody {
  code: string;
  currency: string;
  overdraft_allowed_minor?: number;
}

interface RefundBody {
  amount_minor?: number;
  reason?: string;
}

interface AuthorizationBody {
  account_id: string;
  merchant_account_id: string;
  amount_minor: number;
  currency: string;
  description?: string;
  reference?: string;
  expires_in_seconds?: number;
}

interface CaptureBody {
  amount_minor?: number;
  description?: string;
}

export interface BuildAppOptions {
  pool: pg.Pool;
  idempotency?: IdempotencyStore;
  logger?: boolean;
  serializationMaxRetries?: number;
  idempotencyTtlHours?: number;
}

type IdempotentOutcome<T> =
  | { kind: 'replay'; statusCode: number; body: unknown }
  | { kind: 'result'; statusCode: number; body: T; retries: number };

interface IdempotentRequest<T> {
  idempotency: IdempotencyStore;
  pool: pg.Pool;
  maxRetries: number;
  route: string;
  key: string;
  requestHash: string;
  run: (
    client: pg.PoolClient,
  ) => Promise<{ statusCode: number; body: T; resourceId: string | null }>;
}

/**
 * The idempotency protocol shared by every money-moving endpoint:
 * claim, replay or refuse, run inside SERIALIZABLE, and store the response in
 * the same transaction as the money movement.
 */
async function executeIdempotent<T>(request: IdempotentRequest<T>): Promise<IdempotentOutcome<T>> {
  const claim = await request.idempotency.claim(request.route, request.key, request.requestHash);

  if (claim.kind === 'replay') {
    return { kind: 'replay', statusCode: claim.statusCode, body: claim.body };
  }
  if (claim.kind === 'conflict') {
    if (claim.reason === 'request_mismatch') {
      throw new ApiError(
        409,
        'idempotency_key_reuse',
        'this Idempotency-Key was already used with a different request body',
        { idempotency_key: request.key },
      );
    }
    throw new ApiError(
      409,
      'idempotency_in_progress',
      'a request with this Idempotency-Key is still in progress; retry shortly',
      { idempotency_key: request.key },
    );
  }

  try {
    const outcome = await runSerializable(request.pool, async (client) => {
      const result = await request.run(client);
      // Same transaction as the money movement: the stored response only
      // exists if the movement committed.
      await request.idempotency.complete(request.route, request.key, result, client);
      return result;
    }, {
      maxRetries: request.maxRetries,
      label: request.route,
    });

    return {
      kind: 'result',
      statusCode: outcome.value.statusCode,
      body: outcome.value.body,
      retries: outcome.retries,
    };
  } catch (error) {
    if (error instanceof ApiError && error.statusCode < 500) {
      // Deterministic business failures are stored too, so a retry of the same
      // key sees the same answer instead of a second attempt.
      await request.idempotency.complete(request.route, request.key, {
        statusCode: error.statusCode,
        body: error.toJSON(),
        resourceId: null,
      });
      throw error;
    }
    await request.idempotency.release(request.route, request.key);
    throw error;
  }
}

function sendIdempotent<T>(reply: FastifyReply, outcome: IdempotentOutcome<T>) {
  if (outcome.kind === 'replay') {
    return reply
      .code(outcome.statusCode)
      .header('ledgerline-idempotent-replay', 'true')
      .send(outcome.body);
  }
  return reply
    .code(outcome.statusCode)
    .header('ledgerline-serialization-retries', String(outcome.retries))
    .send(outcome.body);
}

function requireIdempotencyKey(request: FastifyRequest): string {
  const header = request.headers['idempotency-key'];
  if (typeof header !== 'string' || header.trim() === '') {
    throw new ApiError(
      400,
      'idempotency_key_required',
      `an Idempotency-Key header is required for ${request.method} ${request.url.split('?')[0]}`,
    );
  }
  if (header.length > 255) {
    throw new ApiError(400, 'validation_error', 'Idempotency-Key must be at most 255 characters');
  }
  return header;
}

/** Convert a JSON amount, turning a plain parse error into a 400. */
function parseAmount(value: number | undefined): bigint | null {
  if (value === undefined) return null;
  try {
    return toAmountMinor(value);
  } catch (error) {
    throw new ApiError(400, 'validation_error', (error as Error).message);
  }
}

export function buildApp(options: BuildAppOptions): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 64 * 1024,
  });
  const pool = options.pool;
  const idempotency =
    options.idempotency ??
    new IdempotencyStore(pool, { ttlHours: options.idempotencyTtlHours ?? config.idempotencyTtlHours });
  const maxSerializationRetries = options.serializationMaxRetries ?? config.serializationMaxRetries;

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      reply.code(error.statusCode).send(error.toJSON());
      return;
    }
    const fastifyError = error as { validation?: unknown; statusCode?: number; message?: string };
    if (fastifyError.validation) {
      reply.code(400).send({
        error: {
          type: 'invalid_request_error',
          code: 'validation_error',
          message: fastifyError.message ?? 'request validation failed',
          details: { validation: fastifyError.validation },
        },
      });
      return;
    }
    if (fastifyError.statusCode && fastifyError.statusCode < 500) {
      reply.code(fastifyError.statusCode).send({
        error: {
          type: 'invalid_request_error',
          code: 'validation_error',
          message: fastifyError.message ?? 'invalid request',
        },
      });
      return;
    }
    request.log.error({ err: error }, 'unhandled request error');
    // Never leak internal details (SQL text, connection strings) to clients.
    reply.code(500).send({
      error: { type: 'api_error', code: 'internal_error', message: 'internal server error' },
    });
  });

  app.setNotFoundHandler((request, reply) => {
    reply.code(404).send({
      error: {
        type: 'invalid_request_error',
        code: 'not_found',
        message: `no route for ${request.method} ${request.url}`,
      },
    });
  });

  app.get('/healthz', async (_request, reply) => {
    try {
      const latency = await ping(pool);
      return reply.code(200).send({ status: 'ok', database: 'ok', latency_ms: latency });
    } catch (error) {
      return reply.code(503).send({
        status: 'unavailable',
        database: 'error',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  app.post<{ Body: AccountBody }>(
    '/v1/accounts',
    {
      schema: {
        body: {
          type: 'object',
          required: ['code', 'currency'],
          additionalProperties: false,
          properties: {
            code: { type: 'string', pattern: '^[a-z0-9][a-z0-9_:-]{1,63}$' },
            currency: { type: 'string', pattern: '^[A-Z]{3}$' },
            overdraft_allowed_minor: { type: 'integer', minimum: 0, maximum: MAX_AMOUNT_MINOR },
          },
        },
      },
    },
    async (request, reply) => {
      const account = await createAccount(pool, {
        code: request.body.code,
        currency: request.body.currency,
        overdraftAllowedMinor: BigInt(request.body.overdraft_allowed_minor ?? 0),
      });
      return reply.code(201).send(account);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/accounts/:id/balance',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', pattern: UUID_PATTERN } },
        },
      },
    },
    async (request, reply) => {
      const account = await getAccount(pool, request.params.id);
      return reply.code(200).send({
        account_id: account.id,
        code: account.code,
        currency: account.currency,
        balance_minor: account.balance_minor,
        balance_display: account.balance_display,
        reserved_minor: account.reserved_minor,
        available_minor: account.available_minor,
        overdraft_allowed_minor: account.overdraft_allowed_minor,
        updated_at: account.updated_at,
      });
    },
  );

  app.get<{ Params: { id: string }; Querystring: { limit?: number; offset?: number } }>(
    '/v1/accounts/:id/entries',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', pattern: UUID_PATTERN } },
        },
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
            offset: { type: 'integer', minimum: 0, default: 0 },
          },
        },
      },
    },
    async (request, reply) => {
      const account = await getAccount(pool, request.params.id);
      const limit = request.query.limit ?? 20;
      const offset = request.query.offset ?? 0;
      const result = await listEntries(pool, request.params.id, limit, offset);
      return reply.code(200).send({
        account_id: account.id,
        currency: account.currency,
        balance_minor: account.balance_minor,
        total_entries: result.total,
        limit,
        offset,
        entries: result.entries,
      });
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/transfers/:id',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', pattern: UUID_PATTERN } },
        },
      },
    },
    async (request, reply) => {
      const transfer = await getTransfer(pool, request.params.id);
      if (!transfer) {
        throw new ApiError(404, 'transfer_not_found', `transfer ${request.params.id} does not exist`);
      }
      return reply.code(200).send(transfer);
    },
  );

  app.post<{ Body: TransferBody }>(
    '/v1/transfers',
    {
      schema: {
        body: {
          type: 'object',
          required: ['from_account_id', 'to_account_id', 'amount_minor', 'currency'],
          additionalProperties: false,
          properties: {
            from_account_id: { type: 'string', pattern: UUID_PATTERN },
            to_account_id: { type: 'string', pattern: UUID_PATTERN },
            amount_minor: { type: 'integer', minimum: 1, maximum: MAX_AMOUNT_MINOR },
            currency: { type: 'string', pattern: '^[A-Z]{3}$' },
            description: { type: 'string', minLength: 1, maxLength: 500 },
            reference: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
      },
    },
    async (request, reply) => {
      const idempotencyKey = requireIdempotencyKey(request);
      const body = request.body;
      const amountMinor = toAmountMinor(body.amount_minor);
      const requestHash = hashRequest({
        from_account_id: body.from_account_id,
        to_account_id: body.to_account_id,
        amount_minor: toJsonAmount(amountMinor),
        currency: body.currency,
        description: body.description ?? null,
        reference: body.reference ?? null,
      });

      const outcome = await executeIdempotent<TransferView>({
        idempotency,
        pool,
        maxRetries: maxSerializationRetries,
        route: TRANSFERS_ROUTE,
        key: idempotencyKey,
        requestHash,
        run: async (client) => {
          const transfer = await executeTransfer(client, {
            fromAccountId: body.from_account_id,
            toAccountId: body.to_account_id,
            amountMinor,
            currency: body.currency,
            description: body.description ?? null,
            reference: body.reference ?? null,
            idempotencyKey,
          });
          return { statusCode: 201, body: transfer, resourceId: transfer.id };
        },
      });
      return sendIdempotent(reply, outcome);
    },
  );

  app.post<{ Params: { id: string }; Body: RefundBody }>(
    '/v1/transfers/:id/refunds',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', pattern: UUID_PATTERN } },
        },
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            amount_minor: { type: 'integer', minimum: 1, maximum: MAX_AMOUNT_MINOR },
            reason: { type: 'string', minLength: 1, maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      const idempotencyKey = requireIdempotencyKey(request);
      const body = request.body;
      const amountMinor = parseAmount(body.amount_minor);
      const requestHash = hashRequest({
        transfer_id: request.params.id,
        kind: 'refund',
        amount_minor: amountMinor === null ? null : toJsonAmount(amountMinor),
        reason: body.reason ?? null,
      });

      const outcome = await executeIdempotent<RefundView>({
        idempotency,
        pool,
        maxRetries: maxSerializationRetries,
        route: REFUNDS_ROUTE,
        key: idempotencyKey,
        requestHash,
        run: async (client) => {
          const refund = await refundTransfer(client, {
            transferId: request.params.id,
            amountMinor,
            kind: 'refund',
            reason: body.reason ?? null,
            idempotencyKey: `refund:${idempotencyKey}`,
          });
          return { statusCode: 201, body: refund, resourceId: refund.id };
        },
      });
      return sendIdempotent(reply, outcome);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/transfers/:id/reversal',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', pattern: UUID_PATTERN } },
        },
      },
    },
    async (request, reply) => {
      const idempotencyKey = requireIdempotencyKey(request);
      const requestHash = hashRequest({ transfer_id: request.params.id, kind: 'reversal' });

      const outcome = await executeIdempotent<RefundView>({
        idempotency,
        pool,
        maxRetries: maxSerializationRetries,
        route: REVERSAL_ROUTE,
        key: idempotencyKey,
        requestHash,
        run: async (client) => {
          const refund = await refundTransfer(client, {
            transferId: request.params.id,
            kind: 'reversal' satisfies RefundKind,
            idempotencyKey: `reversal:${idempotencyKey}`,
          });
          return { statusCode: 201, body: refund, resourceId: refund.id };
        },
      });
      return sendIdempotent(reply, outcome);
    },
  );

  app.post<{ Body: AuthorizationBody }>(
    '/v1/authorizations',
    {
      schema: {
        body: {
          type: 'object',
          required: ['account_id', 'merchant_account_id', 'amount_minor', 'currency'],
          additionalProperties: false,
          properties: {
            account_id: { type: 'string', pattern: UUID_PATTERN },
            merchant_account_id: { type: 'string', pattern: UUID_PATTERN },
            amount_minor: { type: 'integer', minimum: 1, maximum: MAX_AMOUNT_MINOR },
            currency: { type: 'string', pattern: '^[A-Z]{3}$' },
            description: { type: 'string', minLength: 1, maxLength: 500 },
            reference: { type: 'string', minLength: 1, maxLength: 200 },
            expires_in_seconds: {
              type: 'integer',
              minimum: 1,
              maximum: DEFAULT_AUTHORIZATION_TTL_SECONDS,
            },
          },
        },
      },
    },
    async (request, reply) => {
      const idempotencyKey = requireIdempotencyKey(request);
      const body = request.body;
      const amountMinor = toAmountMinor(body.amount_minor);
      const requestHash = hashRequest({
        account_id: body.account_id,
        merchant_account_id: body.merchant_account_id,
        amount_minor: toJsonAmount(amountMinor),
        currency: body.currency,
        description: body.description ?? null,
        reference: body.reference ?? null,
        expires_in_seconds: body.expires_in_seconds ?? null,
      });

      const outcome = await executeIdempotent<AuthorizationView>({
        idempotency,
        pool,
        maxRetries: maxSerializationRetries,
        route: AUTHORIZATIONS_ROUTE,
        key: idempotencyKey,
        requestHash,
        run: async (client) => {
          const authorization = await createAuthorization(client, {
            accountId: body.account_id,
            merchantAccountId: body.merchant_account_id,
            amountMinor,
            currency: body.currency,
            description: body.description ?? null,
            reference: body.reference ?? null,
            ttlSeconds: body.expires_in_seconds,
          });
          return { statusCode: 201, body: authorization, resourceId: authorization.id };
        },
      });
      return sendIdempotent(reply, outcome);
    },
  );

  app.get<{ Params: { id: string } }>(
    '/v1/authorizations/:id',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', pattern: UUID_PATTERN } },
        },
      },
    },
    async (request, reply) => {
      const authorization = await getAuthorization(pool, request.params.id);
      return reply.code(200).send(authorization);
    },
  );

  app.post<{ Params: { id: string }; Body: CaptureBody }>(
    '/v1/authorizations/:id/captures',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', pattern: UUID_PATTERN } },
        },
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            amount_minor: { type: 'integer', minimum: 1, maximum: MAX_AMOUNT_MINOR },
            description: { type: 'string', minLength: 1, maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      const idempotencyKey = requireIdempotencyKey(request);
      const body = request.body;
      const amountMinor = parseAmount(body.amount_minor);
      const requestHash = hashRequest({
        authorization_id: request.params.id,
        amount_minor: amountMinor === null ? null : toJsonAmount(amountMinor),
        description: body.description ?? null,
      });

      const outcome = await executeIdempotent<CaptureResult>({
        idempotency,
        pool,
        maxRetries: maxSerializationRetries,
        route: CAPTURES_ROUTE,
        key: idempotencyKey,
        requestHash,
        run: async (client) => {
          const capture = await captureAuthorization(client, {
            authorizationId: request.params.id,
            amountMinor,
            idempotencyKey,
            description: body.description ?? null,
          });
          return { statusCode: 201, body: capture, resourceId: capture.transfer.id };
        },
      });
      return sendIdempotent(reply, outcome);
    },
  );

  app.post<{ Params: { id: string } }>(
    '/v1/authorizations/:id/void',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', pattern: UUID_PATTERN } },
        },
      },
    },
    async (request, reply) => {
      const idempotencyKey = requireIdempotencyKey(request);
      const requestHash = hashRequest({ authorization_id: request.params.id, action: 'void' });

      const outcome = await executeIdempotent<AuthorizationView>({
        idempotency,
        pool,
        maxRetries: maxSerializationRetries,
        route: VOID_ROUTE,
        key: idempotencyKey,
        requestHash,
        run: async (client) => {
          const result = await voidAuthorization(client, { authorizationId: request.params.id });
          return { statusCode: 200, body: result.authorization, resourceId: result.authorization.id };
        },
      });
      return sendIdempotent(reply, outcome);
    },
  );

  return app;
}
