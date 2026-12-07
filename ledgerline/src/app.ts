import Fastify, { type FastifyInstance } from 'fastify';
import type pg from 'pg';
import { config } from './config.js';
import { ping, runSerializable } from './db.js';
import { ApiError } from './errors.js';
import { hashRequest, IdempotencyStore, type IdempotencyClaim } from './idempotency.js';
import {
  createAccount,
  executeTransfer,
  getAccount,
  getTransfer,
  listEntries,
  type TransferView,
} from './ledger.js';
import { MAX_AMOUNT_MINOR, toAmountMinor, toJsonAmount } from './money.js';

const UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';
const TRANSFERS_ROUTE = 'POST /v1/transfers';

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

export interface BuildAppOptions {
  pool: pg.Pool;
  idempotency?: IdempotencyStore;
  logger?: boolean;
  serializationMaxRetries?: number;
  idempotencyTtlHours?: number;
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
      const idempotencyKey = request.headers['idempotency-key'];
      if (typeof idempotencyKey !== 'string' || idempotencyKey.trim() === '') {
        throw new ApiError(
          400,
          'idempotency_key_required',
          'an Idempotency-Key header is required for POST /v1/transfers',
        );
      }
      if (idempotencyKey.length > 255) {
        throw new ApiError(400, 'validation_error', 'Idempotency-Key must be at most 255 characters');
      }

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

      const claim: IdempotencyClaim = await idempotency.claim(
        TRANSFERS_ROUTE,
        idempotencyKey,
        requestHash,
      );

      if (claim.kind === 'replay') {
        return reply
          .code(claim.statusCode)
          .header('ledgerline-idempotent-replay', 'true')
          .send(claim.body);
      }
      if (claim.kind === 'conflict') {
        if (claim.reason === 'request_mismatch') {
          throw new ApiError(
            409,
            'idempotency_key_reuse',
            'this Idempotency-Key was already used with a different request body',
            { idempotency_key: idempotencyKey },
          );
        }
        throw new ApiError(
          409,
          'idempotency_in_progress',
          'a request with this Idempotency-Key is still in progress; retry shortly',
          { idempotency_key: idempotencyKey },
        );
      }

      let retries = 0;
      try {
        const outcome = await runSerializable<TransferView>(
          pool,
          async (client) => {
            const transfer = await executeTransfer(client, {
              fromAccountId: body.from_account_id,
              toAccountId: body.to_account_id,
              amountMinor,
              currency: body.currency,
              description: body.description ?? null,
              reference: body.reference ?? null,
              idempotencyKey,
            });
            // Same transaction as the money movement: the stored response only
            // exists if the transfer committed.
            await idempotency.complete(
              TRANSFERS_ROUTE,
              idempotencyKey,
              { statusCode: 201, body: transfer, resourceId: transfer.id },
              client,
            );
            return transfer;
          },
          {
            maxRetries: maxSerializationRetries,
            label: 'POST /v1/transfers',
            onRetry: () => {
              retries += 1;
            },
          },
        );
        retries = outcome.retries;
        return reply
          .code(201)
          .header('ledgerline-serialization-retries', String(retries))
          .send(outcome.value);
      } catch (error) {
        if (error instanceof ApiError && error.statusCode < 500) {
          // Deterministic business failures are stored too, so a retry of the
          // same key sees the same answer instead of a second attempt.
          await idempotency.complete(TRANSFERS_ROUTE, idempotencyKey, {
            statusCode: error.statusCode,
            body: error.toJSON(),
            resourceId: null,
          });
          throw error;
        }
        await idempotency.release(TRANSFERS_ROUTE, idempotencyKey);
        throw error;
      }
    },
  );

  return app;
}
