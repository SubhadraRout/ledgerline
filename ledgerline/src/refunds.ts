import type pg from 'pg';
import { ApiError } from './errors.js';
import { emitOutboxEvent } from './events.js';
import { assertBalanced, lockAccounts, readBalances } from './ledger.js';
import { toJsonAmount } from './money.js';

export type RefundKind = 'refund' | 'reversal';

export interface RefundInput {
  transferId: string;
  /** Omit to refund the whole remaining amount. */
  amountMinor?: bigint | null;
  kind: RefundKind;
  reason?: string | null;
  idempotencyKey: string;
}

export interface RefundView {
  id: string;
  transfer_id: string;
  kind: RefundKind;
  status: 'posted';
  amount_minor: number;
  currency: string;
  reason: string | null;
  created_at: string;
  entry_id: string;
  event_id: string;
  refunded_total_minor: number;
  refundable_minor: number;
  from_account_balance_minor: number;
  to_account_balance_minor: number;
}

interface TransferRow {
  id: string;
  from_account_id: string;
  to_account_id: string;
  amount_minor: string;
  currency: string;
  description: string | null;
  reference: string | null;
}

async function lockTransfer(client: pg.PoolClient, transferId: string): Promise<TransferRow> {
  const { rows } = await client.query<TransferRow>(
    `SELECT id, from_account_id, to_account_id, amount_minor, currency, description, reference
       FROM transfers WHERE id = $1
       FOR UPDATE`,
    [transferId],
  );
  const row = rows[0];
  if (!row) throw new ApiError(404, 'transfer_not_found', `transfer ${transferId} does not exist`);
  return row;
}

async function refundedTotal(client: pg.PoolClient, transferId: string): Promise<bigint> {
  const { rows } = await client.query<{ refunded: string }>(
    // Refund rows are locked implicitly by the transfer row lock held above:
    // every refund path takes that lock first, so the sum cannot change under us.
    'SELECT coalesce(sum(amount_minor), 0)::text AS refunded FROM refunds WHERE transfer_id = $1',
    [transferId],
  );
  return BigInt(rows[0]?.refunded ?? '0');
}

/**
 * Post a compensating entry against a posted transfer.
 *
 * The money path is the mirror image of the original: debit the account that
 * was credited, credit the account that was debited. Nothing is edited or
 * deleted, so the original entry stays exactly as it was written and the pair
 * of entries explains the full history.
 */
export async function refundTransfer(
  client: pg.PoolClient,
  input: RefundInput,
): Promise<RefundView> {
  const transfer = await lockTransfer(client, input.transferId);

  // Both account rows, always in ascending id order — the same order the
  // transfer path uses, so refunds and transfers cannot deadlock each other.
  const accounts = await lockAccounts(client, [transfer.from_account_id, transfer.to_account_id]);
  const source = accounts.get(transfer.from_account_id)!;
  const destination = accounts.get(transfer.to_account_id)!;

  const currency = transfer.currency.trim();
  if (destination.currency.trim() !== currency || source.currency.trim() !== currency) {
    throw new ApiError(422, 'currency_mismatch', 'the transfer accounts disagree on currency', {
      transfer_currency: currency,
    });
  }

  const transferAmount = BigInt(transfer.amount_minor);
  const alreadyRefunded = await refundedTotal(client, transfer.id);
  const remaining = transferAmount - alreadyRefunded;

  if (remaining <= 0n) {
    throw new ApiError(
      409,
      'transfer_fully_refunded',
      'this transfer has already been refunded in full',
      {
        transfer_id: transfer.id,
        transfer_amount_minor: toJsonAmount(transferAmount),
        refunded_minor: toJsonAmount(alreadyRefunded),
      },
    );
  }

  if (input.kind === 'reversal' && alreadyRefunded > 0n) {
    throw new ApiError(
      409,
      'refund_not_possible',
      'a reversal must undo the whole transfer, but part of it has already been refunded; refund the remainder instead',
      { transfer_id: transfer.id, refunded_minor: toJsonAmount(alreadyRefunded) },
    );
  }

  const amount = input.amountMinor ?? remaining;
  if (amount <= 0n) {
    throw new ApiError(422, 'invalid_refund', 'amount_minor must be greater than zero');
  }
  if (amount > remaining) {
    throw new ApiError(422, 'refund_exceeds_transfer', 'the refund is larger than the unrefunded amount', {
      transfer_id: transfer.id,
      transfer_amount_minor: toJsonAmount(transferAmount),
      refunded_minor: toJsonAmount(alreadyRefunded),
      refundable_minor: toJsonAmount(remaining),
      requested_minor: toJsonAmount(amount),
    });
  }

  // The refunding side must actually hold the money. Money that is already held
  // for another capture is not spendable, so it is excluded by the predicate.
  const debit = await client.query<{ balance_minor: string; reserved_minor: string }>(
    `UPDATE accounts
        SET balance_minor = balance_minor - $2
      WHERE id = $1
        AND balance_minor - reserved_minor - $2 >= -overdraft_allowed_minor
      RETURNING balance_minor, reserved_minor`,
    [transfer.to_account_id, amount.toString()],
  );
  if (debit.rowCount === 0) {
    const available =
      BigInt(destination.balance_minor) +
      BigInt(destination.overdraft_allowed_minor) -
      BigInt(destination.reserved_minor);
    throw new ApiError(
      402,
      'insufficient_funds',
      'the refunding account does not have enough available balance to return this money',
      {
        account_id: transfer.to_account_id,
        available_minor: toJsonAmount(available > 0n ? available : 0n),
        reserved_minor: toJsonAmount(BigInt(destination.reserved_minor)),
        requested_minor: toJsonAmount(amount),
      },
    );
  }

  const credit = await client.query<{ balance_minor: string }>(
    `UPDATE accounts
        SET balance_minor = balance_minor + $2
      WHERE id = $1
      RETURNING balance_minor`,
    [transfer.from_account_id, amount.toString()],
  );
  if (!credit.rows[0]) throw new Error('refund credit lost the source account');

  const description =
    input.kind === 'reversal'
      ? `reversal of transfer ${transfer.id}`
      : `refund of transfer ${transfer.id}`;

  const refundInsert = await client.query<{ id: string; created_at: Date }>(
    `INSERT INTO refunds (transfer_id, kind, amount_minor, currency, reason, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, created_at`,
    [
      transfer.id,
      input.kind,
      amount.toString(),
      currency,
      input.reason ?? null,
      input.idempotencyKey,
    ],
  );
  const refundRow = refundInsert.rows[0];
  if (!refundRow) throw new Error('refund insert returned no rows');

  const entryId = (await client.query<{ id: string }>(
    `INSERT INTO journal_entries (id, refund_id, description)
     VALUES (gen_random_uuid(), $1, $2)
     RETURNING id`,
    [refundRow.id, description],
  )).rows[0]?.id;
  if (!entryId) throw new Error('refund entry insert returned no rows');

  // Mirror of the original entry: debit the recipient, credit the payer.
  await client.query(
    `INSERT INTO postings (entry_id, account_id, direction, amount_minor, currency)
     VALUES ($1, $2, 'debit', $3, $4),
            ($1, $5, 'credit', $3, $4)`,
    [entryId, transfer.to_account_id, amount.toString(), currency, transfer.from_account_id],
  );

  assertBalanced([
    { direction: 'debit', amountMinor: amount },
    { direction: 'credit', amountMinor: amount },
  ]);

  const refundedAfter = alreadyRefunded + amount;
  const eventType = input.kind === 'reversal' ? 'transfer.reversed' : 'transfer.refunded';
  const { eventId } = await emitOutboxEvent(client, {
    eventType,
    aggregateId: transfer.id,
    data: {
      transfer_id: transfer.id,
      refund_id: refundRow.id,
      kind: input.kind,
      amount_minor: toJsonAmount(amount),
      refunded_total_minor: toJsonAmount(refundedAfter),
      refundable_minor: toJsonAmount(transferAmount - refundedAfter),
      currency,
      reason: input.reason ?? null,
      from_account_id: transfer.from_account_id,
      to_account_id: transfer.to_account_id,
    },
  });

  const balances = await readBalances(client, [transfer.from_account_id, transfer.to_account_id]);
  const balanceOf = (id: string) => Number(balances.get(id)?.balance_minor ?? '0');

  return {
    id: refundRow.id,
    transfer_id: transfer.id,
    kind: input.kind,
    status: 'posted',
    amount_minor: toJsonAmount(amount),
    currency,
    reason: input.reason ?? null,
    created_at: refundRow.created_at.toISOString(),
    entry_id: entryId,
    event_id: eventId,
    refunded_total_minor: toJsonAmount(refundedAfter),
    refundable_minor: toJsonAmount(transferAmount - refundedAfter),
    from_account_balance_minor: balanceOf(transfer.from_account_id),
    to_account_balance_minor: balanceOf(transfer.to_account_id),
  };
}

export interface RefundSummary {
  refunded_minor: bigint;
  refundable_minor: bigint;
  refunds: { id: string; kind: RefundKind; amount_minor: number; reason: string | null; created_at: string }[];
}

/** Read-only summary used by GET /v1/transfers/:id. */
export async function summariseRefunds(
  client: pg.Pool | pg.PoolClient,
  transferId: string,
): Promise<RefundSummary> {
  const { rows } = await client.query<{
    id: string;
    kind: RefundKind;
    amount_minor: string;
    reason: string | null;
    created_at: Date;
    transfer_amount: string;
  }>(
    `SELECT r.id, r.kind, r.amount_minor, r.reason, r.created_at, t.amount_minor AS transfer_amount
       FROM refunds r
       JOIN transfers t ON t.id = r.transfer_id
      WHERE r.transfer_id = $1
      ORDER BY r.created_at, r.id`,
    [transferId],
  );

  let refunded = 0n;
  for (const row of rows) refunded += BigInt(row.amount_minor);
  const transferAmount = rows[0] ? BigInt(rows[0].transfer_amount) : 0n;

  return {
    refunded_minor: refunded,
    refundable_minor: transferAmount - refunded,
    refunds: rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      amount_minor: Number(row.amount_minor),
      reason: row.reason,
      created_at: row.created_at.toISOString(),
    })),
  };
}
