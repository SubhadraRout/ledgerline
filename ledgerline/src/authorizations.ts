import type pg from 'pg';
import { withTransaction } from './db.js';
import { ApiError } from './errors.js';
import { emitOutboxEvent } from './events.js';
import { executeTransfer, lockAccounts, readBalances, type TransferView } from './ledger.js';
import { toJsonAmount } from './money.js';

export const DEFAULT_AUTHORIZATION_TTL_SECONDS = 7 * 24 * 60 * 60;

export type AuthorizationStatus = 'authorized' | 'captured' | 'voided' | 'expired';

interface AuthorizationRow {
  id: string;
  account_id: string;
  merchant_account_id: string;
  amount_minor: string;
  captured_minor: string;
  currency: string;
  status: AuthorizationStatus;
  description: string | null;
  reference: string | null;
  expires_at: Date;
  created_at: Date;
  updated_at: Date;
  expired?: boolean;
}

const AUTHORIZATION_COLUMNS = `id, account_id, merchant_account_id, amount_minor, captured_minor,
  currency, status, description, reference, expires_at, created_at, updated_at`;

export interface AuthorizationView {
  id: string;
  account_id: string;
  merchant_account_id: string;
  amount_minor: number;
  captured_minor: number;
  remaining_minor: number;
  currency: string;
  status: AuthorizationStatus;
  description: string | null;
  reference: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
  account_balance_minor: number;
  account_reserved_minor: number;
  merchant_balance_minor: number;
}

function view(row: AuthorizationRow, balances: Map<string, { balance_minor: string; reserved_minor: string }>): AuthorizationView {
  const amount = BigInt(row.amount_minor);
  const captured = BigInt(row.captured_minor);
  return {
    id: row.id,
    account_id: row.account_id,
    merchant_account_id: row.merchant_account_id,
    amount_minor: toJsonAmount(amount),
    captured_minor: toJsonAmount(captured),
    remaining_minor: toJsonAmount(amount - captured),
    currency: row.currency.trim(),
    status: row.status,
    description: row.description,
    reference: row.reference,
    expires_at: row.expires_at.toISOString(),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    account_balance_minor: Number(balances.get(row.account_id)?.balance_minor ?? '0'),
    account_reserved_minor: Number(balances.get(row.account_id)?.reserved_minor ?? '0'),
    merchant_balance_minor: Number(balances.get(row.merchant_account_id)?.balance_minor ?? '0'),
  };
}

async function lockAuthorization(client: pg.PoolClient, authorizationId: string): Promise<AuthorizationRow> {
  const { rows } = await client.query<AuthorizationRow>(
    `SELECT ${AUTHORIZATION_COLUMNS}, expires_at <= now() AS expired
       FROM authorizations
      WHERE id = $1
      FOR UPDATE`,
    [authorizationId],
  );
  const row = rows[0];
  if (!row) {
    throw new ApiError(404, 'authorization_not_found', `authorization ${authorizationId} does not exist`);
  }
  return row;
}

export interface CreateAuthorizationInput {
  accountId: string;
  merchantAccountId: string;
  amountMinor: bigint;
  currency: string;
  description?: string | null;
  reference?: string | null;
  ttlSeconds?: number;
}

/**
 * Reserve money on the payer's account without moving it.
 *
 * The hold lives in accounts.reserved_minor, outside the posting stream, so the
 * double-entry invariants are untouched: no journal entry exists yet because no
 * money has moved. The reservation predicate makes the "available balance"
 * rule a property of the row lock.
 */
export async function createAuthorization(
  client: pg.PoolClient,
  input: CreateAuthorizationInput,
): Promise<AuthorizationView> {
  if (input.accountId === input.merchantAccountId) {
    throw new ApiError(
      422,
      'invalid_authorization',
      'account_id and merchant_account_id must differ',
    );
  }

  const accounts = await lockAccounts(client, [input.accountId, input.merchantAccountId]);
  const payer = accounts.get(input.accountId)!;
  const merchant = accounts.get(input.merchantAccountId)!;
  const payerCurrency = payer.currency.trim();
  const merchantCurrency = merchant.currency.trim();
  if (payerCurrency !== merchantCurrency || payerCurrency !== input.currency) {
    throw new ApiError(422, 'currency_mismatch', 'the payer, merchant and authorization must share one currency', {
      account_currency: payerCurrency,
      merchant_currency: merchantCurrency,
      authorization_currency: input.currency,
    });
  }

  const reserve = await client.query<{ balance_minor: string; reserved_minor: string }>(
    `UPDATE accounts
        SET reserved_minor = reserved_minor + $2
      WHERE id = $1
        AND balance_minor - reserved_minor - $2 >= -overdraft_allowed_minor
      RETURNING balance_minor, reserved_minor`,
    [input.accountId, input.amountMinor.toString()],
  );
  if (reserve.rowCount === 0) {
    const available =
      BigInt(payer.balance_minor) + BigInt(payer.overdraft_allowed_minor) - BigInt(payer.reserved_minor);
    throw new ApiError(
      402,
      'insufficient_funds',
      'the payer does not have enough available balance to hold for this authorization',
      {
        account_id: input.accountId,
        available_minor: toJsonAmount(available > 0n ? available : 0n),
        reserved_minor: toJsonAmount(BigInt(payer.reserved_minor)),
        requested_minor: toJsonAmount(input.amountMinor),
      },
    );
  }

  const ttlSeconds = input.ttlSeconds ?? DEFAULT_AUTHORIZATION_TTL_SECONDS;
  const { rows } = await client.query<AuthorizationRow>(
    `INSERT INTO authorizations
       (account_id, merchant_account_id, amount_minor, currency, description, reference, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7))
     RETURNING ${AUTHORIZATION_COLUMNS}`,
    [
      input.accountId,
      input.merchantAccountId,
      input.amountMinor.toString(),
      input.currency,
      input.description ?? null,
      input.reference ?? null,
      ttlSeconds,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error('authorization insert returned no rows');

  await emitOutboxEvent(client, {
    eventType: 'authorization.held',
    aggregateId: row.id,
    data: {
      authorization_id: row.id,
      account_id: row.account_id,
      merchant_account_id: row.merchant_account_id,
      amount_minor: toJsonAmount(input.amountMinor),
      currency: input.currency,
      expires_at: row.expires_at.toISOString(),
    },
  });

  const balances = await readBalances(client, [input.accountId, input.merchantAccountId]);
  return view(row, balances);
}

export interface CaptureAuthorizationInput {
  authorizationId: string;
  /** Omit to capture the whole remaining amount. */
  amountMinor?: bigint | null;
  idempotencyKey: string;
  description?: string | null;
}

export interface CaptureResult {
  authorization: AuthorizationView;
  transfer: TransferView;
}

/**
 * Turn (part of) a hold into a real, posted transfer.
 *
 * Order matters: the held portion is released first, then the transfers use
 * case debits the payer with the same predicate every other money movement
 * uses. Because the release and the debit happen under one transaction, the
 * money cannot be spent between the two statements.
 */
export async function captureAuthorization(
  client: pg.PoolClient,
  input: CaptureAuthorizationInput,
): Promise<CaptureResult> {
  const authorization = await lockAuthorization(client, input.authorizationId);

  if (authorization.status === 'voided') {
    throw new ApiError(409, 'authorization_not_capturable', 'this authorization has been voided');
  }
  if (authorization.status === 'expired' || authorization.expired) {
    throw new ApiError(409, 'authorization_expired', 'this authorization has expired and can no longer be captured');
  }
  if (authorization.status === 'captured') {
    throw new ApiError(409, 'authorization_not_capturable', 'this authorization has been captured in full');
  }

  const amount = BigInt(authorization.amount_minor);
  const captured = BigInt(authorization.captured_minor);
  const remaining = amount - captured;
  const requested = input.amountMinor ?? remaining;
  if (requested <= 0n) {
    throw new ApiError(409, 'authorization_not_capturable', 'this authorization has nothing left to capture');
  }
  if (requested > remaining) {
    throw new ApiError(422, 'capture_exceeds_authorization', 'the capture is larger than the uncaptured amount', {
      authorization_id: authorization.id,
      authorized_minor: toJsonAmount(amount),
      captured_minor: toJsonAmount(captured),
      capturable_minor: toJsonAmount(remaining),
      requested_minor: toJsonAmount(requested),
    });
  }

  // Lock both account rows before mutating either, in the same ascending-id
  // order as every other money path.
  await lockAccounts(client, [authorization.account_id, authorization.merchant_account_id]);

  const release = await client.query<{ balance_minor: string; reserved_minor: string }>(
    `UPDATE accounts
        SET reserved_minor = reserved_minor - $2
      WHERE id = $1
        AND reserved_minor >= $2
      RETURNING balance_minor, reserved_minor`,
    [authorization.account_id, requested.toString()],
  );
  if (release.rowCount === 0) {
    throw new Error('reserved balance underflow while capturing an authorization');
  }

  const transfer = await executeTransfer(client, {
    fromAccountId: authorization.account_id,
    toAccountId: authorization.merchant_account_id,
    amountMinor: requested,
    currency: authorization.currency.trim(),
    description: input.description ?? `capture of authorization ${authorization.id}`,
    reference: `authorization:${authorization.id}`,
    idempotencyKey: `capture:${authorization.id}:${input.idempotencyKey}`,
  });

  const { rows } = await client.query<AuthorizationRow>(
    `UPDATE authorizations
        SET captured_minor = captured_minor + $2,
            status = CASE WHEN captured_minor + $2 = amount_minor THEN 'captured' ELSE 'authorized' END
      WHERE id = $1
      RETURNING ${AUTHORIZATION_COLUMNS}`,
    [authorization.id, requested.toString()],
  );
  const updated = rows[0];
  if (!updated) throw new Error('authorization update lost the row');

  await emitOutboxEvent(client, {
    eventType: 'authorization.captured',
    aggregateId: authorization.id,
    data: {
      authorization_id: authorization.id,
      transfer_id: transfer.id,
      amount_minor: toJsonAmount(requested),
      captured_minor: updated.captured_minor,
      currency: updated.currency.trim(),
      status: updated.status,
    },
  });

  const balances = await readBalances(client, [authorization.account_id, authorization.merchant_account_id]);
  return { authorization: view(updated, balances), transfer };
}

export interface VoidResult {
  authorization: AuthorizationView;
  already_final: boolean;
}

/**
 * Release whatever is still held. Voiding an authorization that is already
 * voided or expired is a no-op: the hold is gone and no money ever moved.
 */
export async function voidAuthorization(
  client: pg.PoolClient,
  input: { authorizationId: string },
): Promise<VoidResult> {
  const authorization = await lockAuthorization(client, input.authorizationId);

  if (authorization.status === 'captured') {
    throw new ApiError(
      409,
      'authorization_not_capturable',
      'this authorization has been captured in full; refund the capture instead of voiding it',
    );
  }

  const balances = await lockAccounts(client, [authorization.account_id, authorization.merchant_account_id]);

  if (authorization.status === 'voided' || authorization.status === 'expired') {
    const fresh = await readBalances(client, [authorization.account_id, authorization.merchant_account_id]);
    return { authorization: view(authorization, fresh), already_final: true };
  }

  const remaining = BigInt(authorization.amount_minor) - BigInt(authorization.captured_minor);
  if (remaining > 0n) {
    const release = await client.query(
      `UPDATE accounts
          SET reserved_minor = reserved_minor - $2
        WHERE id = $1
          AND reserved_minor >= $2`,
      [authorization.account_id, remaining.toString()],
    );
    if (release.rowCount === 0) {
      throw new Error('reserved balance underflow while voiding an authorization');
    }
  }

  const { rows } = await client.query<AuthorizationRow>(
    `UPDATE authorizations SET status = 'voided' WHERE id = $1 RETURNING ${AUTHORIZATION_COLUMNS}`,
    [authorization.id],
  );
  const updated = rows[0];
  if (!updated) throw new Error('authorization update lost the row');

  await emitOutboxEvent(client, {
    eventType: 'authorization.voided',
    aggregateId: authorization.id,
    data: {
      authorization_id: authorization.id,
      account_id: authorization.account_id,
      merchant_account_id: authorization.merchant_account_id,
      released_minor: toJsonAmount(remaining),
      captured_minor: updated.captured_minor,
      currency: updated.currency.trim(),
    },
  });

  void balances;
  const fresh = await readBalances(client, [authorization.account_id, authorization.merchant_account_id]);
  return { authorization: view(updated, fresh), already_final: false };
}

export async function getAuthorization(
  client: pg.Pool | pg.PoolClient,
  authorizationId: string,
): Promise<AuthorizationView> {
  const { rows } = await client.query<AuthorizationRow>(
    `SELECT ${AUTHORIZATION_COLUMNS}, expires_at <= now() AS expired
       FROM authorizations WHERE id = $1`,
    [authorizationId],
  );
  const row = rows[0];
  if (!row) {
    throw new ApiError(404, 'authorization_not_found', `authorization ${authorizationId} does not exist`);
  }
  const balances = await readBalances(client, [row.account_id, row.merchant_account_id]);
  return view({ ...row, status: row.status === 'authorized' && row.expired ? 'expired' : row.status }, balances);
}

export interface ExpireResult {
  expired: number;
  released_minor: number;
  authorization_ids: string[];
}

/**
 * Release holds whose authorization window has passed. Intended to be run by a
 * scheduler (`npm run authorizations:expire`); capture already refuses an
 * expired authorization, so this job only returns held funds to spendable.
 */
export async function expireAuthorizations(
  pool: pg.Pool,
  options: { limit?: number } = {},
): Promise<ExpireResult> {
  const limit = options.limit ?? 100;
  return withTransaction(
    pool,
    async (client) => {
      const { rows } = await client.query<{ id: string; account_id: string; remaining: string }>(
        `SELECT id, account_id, (amount_minor - captured_minor)::text AS remaining
           FROM authorizations
          WHERE status = 'authorized' AND expires_at <= now()
          ORDER BY expires_at
          FOR UPDATE SKIP LOCKED
          LIMIT $1`,
        [limit],
      );

      let released = 0n;
      const ids: string[] = [];
      for (const row of rows) {
        const remaining = BigInt(row.remaining);
        if (remaining > 0n) {
          const release = await client.query(
            `UPDATE accounts
                SET reserved_minor = reserved_minor - $2
              WHERE id = $1
                AND reserved_minor >= $2`,
            [row.account_id, remaining.toString()],
          );
          if (release.rowCount === 0) {
            throw new Error(`reserved balance underflow while expiring authorization ${row.id}`);
          }
        }
        await client.query(
          `UPDATE authorizations SET status = 'expired' WHERE id = $1 AND status = 'authorized'`,
          [row.id],
        );
        released += remaining;
        ids.push(row.id);
      }

      return { expired: ids.length, released_minor: Number(released), authorization_ids: ids };
    },
    'serializable',
  );
}
