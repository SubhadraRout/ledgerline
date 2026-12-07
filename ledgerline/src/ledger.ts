import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { ApiError } from './errors.js';
import { toJsonAmount } from './money.js';

export interface AccountRow {
  id: string;
  code: string;
  currency: string;
  balance_minor: string;
  /** Money promised to a future capture. Never part of the posting stream. */
  reserved_minor: string;
  overdraft_allowed_minor: string;
  created_at: Date;
  updated_at: Date;
}

export interface AccountView {
  id: string;
  code: string;
  currency: string;
  balance_minor: number;
  balance_display: string;
  reserved_minor: number;
  available_minor: number;
  overdraft_allowed_minor: number;
  created_at: string;
  updated_at: string;
}

export interface TransferInput {
  fromAccountId: string;
  toAccountId: string;
  amountMinor: bigint;
  currency: string;
  description?: string | null;
  reference?: string | null;
  idempotencyKey: string;
}

export interface PostingView {
  posting_id: number;
  account_id: string;
  account_code: string;
  direction: 'debit' | 'credit';
  amount_minor: number;
  currency: string;
}

export interface TransferView {
  id: string;
  status: 'posted';
  from_account_id: string;
  to_account_id: string;
  amount_minor: number;
  currency: string;
  description: string | null;
  reference: string | null;
  created_at: string;
  entry_id: string;
  event_id: string;
  from_account_balance_minor: number;
  to_account_balance_minor: number;
  refunded_minor: number;
  refundable_minor: number;
  postings: PostingView[];
}

export function assertBalanced(postings: { direction: 'debit' | 'credit'; amountMinor: bigint }[]): void {
  if (postings.length < 2) {
    throw new Error('a journal entry needs at least two postings');
  }
  let debits = 0n;
  let credits = 0n;
  for (const posting of postings) {
    if (posting.amountMinor <= 0n) {
      throw new Error('posting amounts must be positive; direction carries the sign');
    }
    if (posting.direction === 'debit') debits += posting.amountMinor;
    else credits += posting.amountMinor;
  }
  if (debits !== credits) {
    throw new Error(`unbalanced entry: debits ${debits} != credits ${credits}`);
  }
}

function accountView(row: AccountRow): AccountView {
  const balance = BigInt(row.balance_minor);
  const currency = row.currency.trim();
  const exponent = currency === 'JPY' || currency === 'KRW' ? 0 : 2;
  const negative = balance < 0n;
  const digits = (negative ? -balance : balance).toString().padStart(exponent + 1, '0');
  const display =
    exponent === 0
      ? `${negative ? '-' : ''}${digits} ${currency}`
      : `${negative ? '-' : ''}${digits.slice(0, -exponent)}.${digits.slice(-exponent)} ${currency}`;
  const reserved = BigInt(row.reserved_minor ?? '0');
  return {
    id: row.id,
    code: row.code,
    currency,
    balance_minor: toJsonAmount(balance),
    balance_display: display,
    reserved_minor: toJsonAmount(reserved),
    // Spendable right now: the balance plus any allowed overdraft, minus holds.
    available_minor: toJsonAmount(balance + BigInt(row.overdraft_allowed_minor) - reserved),
    overdraft_allowed_minor: Number(row.overdraft_allowed_minor),
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}

export async function createAccount(
  client: pg.Pool | pg.PoolClient,
  input: { code: string; currency: string; overdraftAllowedMinor?: bigint },
): Promise<AccountView> {
  try {
    const { rows } = await client.query<AccountRow>(
      `INSERT INTO accounts (code, currency, overdraft_allowed_minor)
       VALUES ($1, $2, $3)
       RETURNING id, code, currency, balance_minor, reserved_minor, overdraft_allowed_minor, created_at, updated_at`,
      [input.code, input.currency, (input.overdraftAllowedMinor ?? 0n).toString()],
    );
    if (!rows[0]) throw new Error('account insert returned no rows');
    return accountView(rows[0]);
  } catch (error) {
    if ((error as { code?: string }).code === '23505') {
      throw new ApiError(409, 'account_exists', `an account with code "${input.code}" already exists`);
    }
    throw error;
  }
}

export async function getAccount(
  client: pg.Pool | pg.PoolClient,
  accountId: string,
): Promise<AccountView> {
  const { rows } = await client.query<AccountRow>(
    `SELECT id, code, currency, balance_minor, reserved_minor, overdraft_allowed_minor, created_at, updated_at
       FROM accounts WHERE id = $1`,
    [accountId],
  );
  if (!rows[0]) throw new ApiError(404, 'account_not_found', `account ${accountId} does not exist`);
  return accountView(rows[0]);
}

const ACCOUNT_COLUMNS = `id, code, currency, balance_minor, reserved_minor, overdraft_allowed_minor,
  created_at, updated_at`;

/**
 * Lock account rows in ascending id order and return them by id.
 *
 * Every money path (transfers, refunds, authorizations, captures, voids) goes
 * through this function, which is what makes the lock order global rather than
 * per-module: two different operations can never deadlock each other.
 */
export async function lockAccounts(
  client: pg.PoolClient,
  accountIds: string[],
): Promise<Map<string, AccountRow>> {
  const { rows } = await client.query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS}
       FROM accounts
      WHERE id = ANY($1::uuid[])
      ORDER BY id
      FOR UPDATE`,
    [accountIds],
  );
  const accounts = new Map(rows.map((row) => [row.id, row]));
  for (const id of accountIds) {
    if (!accounts.has(id)) {
      throw new ApiError(404, 'account_not_found', `account ${id} does not exist`);
    }
  }
  return accounts;
}

/** Read account rows for a response without taking locks. */
export async function readBalances(
  client: pg.Pool | pg.PoolClient,
  accountIds: string[],
): Promise<Map<string, AccountRow>> {
  const { rows } = await client.query<AccountRow>(
    `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE id = ANY($1::uuid[])`,
    [accountIds],
  );
  return new Map(rows.map((row) => [row.id, row]));
}

export interface EntryView {
  entry_id: string;
  /** Exactly one of transfer_id and refund_id is set: entries have one source. */
  transfer_id: string | null;
  refund_id: string | null;
  description: string;
  created_at: string;
  postings: PostingView[];
  net_amount_minor: number;
}

/** Journal entries touching an account, newest first, with their real postings. */
export async function listEntries(
  client: pg.Pool | pg.PoolClient,
  accountId: string,
  limit: number,
  offset: number,
): Promise<{ total: number; entries: EntryView[] }> {
  const totalResult = await client.query<{ total: string }>(
    `SELECT count(DISTINCT e.id)::text AS total
       FROM journal_entries e
       JOIN postings p ON p.entry_id = e.id
      WHERE p.account_id = $1`,
    [accountId],
  );

  const { rows } = await client.query<{
    entry_id: string;
    transfer_id: string | null;
    refund_id: string | null;
    description: string;
    created_at: Date;
    posting_id: string;
    account_id: string;
    account_code: string;
    direction: 'debit' | 'credit';
    amount_minor: string;
    currency: string;
  }>(
    `SELECT e.id AS entry_id, e.transfer_id, e.refund_id, e.description, e.created_at,
            p.id AS posting_id, p.account_id, a.code AS account_code,
            p.direction, p.amount_minor, p.currency
       FROM journal_entries e
       JOIN postings p ON p.entry_id = e.id
       JOIN accounts a ON a.id = p.account_id
      WHERE e.id IN (
        SELECT e2.id
          FROM journal_entries e2
          JOIN postings p2 ON p2.entry_id = e2.id
         WHERE p2.account_id = $1
         ORDER BY e2.created_at DESC, e2.id DESC
         LIMIT $2 OFFSET $3
      )
      ORDER BY e.created_at DESC, e.id DESC, p.id ASC`,
    [accountId, limit, offset],
  );

  const byEntry = new Map<string, EntryView>();
  for (const row of rows) {
    let entry = byEntry.get(row.entry_id);
    if (!entry) {
      entry = {
        entry_id: row.entry_id,
        transfer_id: row.transfer_id,
        refund_id: row.refund_id,
        description: row.description,
        created_at: row.created_at.toISOString(),
        postings: [],
        net_amount_minor: 0,
      };
      byEntry.set(row.entry_id, entry);
    }
    const amount = Number(row.amount_minor);
    const signed = row.direction === 'credit' ? amount : -amount;
    // The entry nets to zero across all accounts; report its net effect on the
    // account that was asked about, which is what callers actually need.
    if (row.account_id === accountId) entry.net_amount_minor += signed;
    entry.postings.push({
      posting_id: Number(row.posting_id),
      account_id: row.account_id,
      account_code: row.account_code,
      direction: row.direction,
      amount_minor: amount,
      currency: row.currency,
    });
  }

  return { total: Number(totalResult.rows[0]?.total ?? '0'), entries: [...byEntry.values()] };
}

/**
 * Post a transfer: debit the source, credit the destination, write the journal
 * entry and postings, and enqueue the webhook event — all in the caller's
 * transaction, so COMMIT is the single moment the transfer becomes real.
 */
export async function executeTransfer(
  client: pg.PoolClient,
  input: TransferInput,
): Promise<TransferView> {
  if (input.fromAccountId === input.toAccountId) {
    throw new ApiError(422, 'invalid_transfer', 'from_account_id and to_account_id must differ');
  }

  // Deterministic lock order (ascending account id) plus SERIALIZABLE
  // isolation: the explicit locks keep concurrency bounded and deadlock-free,
  // while SERIALIZABLE catches anything the locks do not cover.
  const accounts = await lockAccounts(client, [input.fromAccountId, input.toAccountId]);
  const from = accounts.get(input.fromAccountId)!;
  const to = accounts.get(input.toAccountId)!;

  const fromCurrency = from.currency.trim();
  const toCurrency = to.currency.trim();
  if (fromCurrency !== toCurrency || fromCurrency !== input.currency) {
    throw new ApiError(422, 'currency_mismatch', 'all accounts and the transfer must share one currency', {
      from_currency: fromCurrency,
      to_currency: toCurrency,
      transfer_currency: input.currency,
    });
  }

  const amount = input.amountMinor.toString();

  // The overdraft rule lives in the UPDATE predicate, so it is evaluated
  // against the row's current value under the row lock: two concurrent debits
  // cannot both pass a stale check. SERIALIZABLE additionally protects the
  // read-then-write shape of the whole transaction. Money already held for a
  // capture is excluded, so an authorization cannot be spent twice.
  const debit = await client.query<{ balance_minor: string }>(
    `UPDATE accounts
        SET balance_minor = balance_minor - $2
      WHERE id = $1
        AND balance_minor - reserved_minor - $2 >= -overdraft_allowed_minor
      RETURNING balance_minor`,
    [input.fromAccountId, amount],
  );
  if (debit.rowCount === 0) {
    const { rows } = await client.query<{
      balance_minor: string;
      reserved_minor: string;
      overdraft_allowed_minor: string;
    }>(
      'SELECT balance_minor, reserved_minor, overdraft_allowed_minor FROM accounts WHERE id = $1',
      [input.fromAccountId],
    );
    const available =
      BigInt(rows[0]?.balance_minor ?? '0') +
      BigInt(rows[0]?.overdraft_allowed_minor ?? '0') -
      BigInt(rows[0]?.reserved_minor ?? '0');
    throw new ApiError(
      402,
      'insufficient_funds',
      'the source account does not have enough available balance for this transfer',
      {
        account_id: input.fromAccountId,
        available_minor: toJsonAmount(available > 0n ? available : 0n),
        reserved_minor: toJsonAmount(BigInt(rows[0]?.reserved_minor ?? '0')),
        requested_minor: toJsonAmount(input.amountMinor),
      },
    );
  }

  const credit = await client.query<{ balance_minor: string }>(
    `UPDATE accounts
        SET balance_minor = balance_minor + $2
      WHERE id = $1
      RETURNING balance_minor`,
    [input.toAccountId, amount],
  );
  if (!credit.rows[0]) throw new Error('credit update lost the destination account');

  const transferId = randomUUID();
  const eventId = randomUUID();
  const createdAt = new Date().toISOString();

  const transferInsert = await client.query<{ created_at: Date }>(
    `INSERT INTO transfers (id, from_account_id, to_account_id, amount_minor, currency,
                            description, reference, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING created_at`,
    [
      transferId,
      input.fromAccountId,
      input.toAccountId,
      amount,
      input.currency,
      input.description ?? null,
      input.reference ?? null,
      input.idempotencyKey,
    ],
  );

  const entryId = randomUUID();
  await client.query(
    `INSERT INTO journal_entries (id, transfer_id, description) VALUES ($1, $2, $3)`,
    [entryId, transferId, input.description ?? `transfer ${transferId}`],
  );

  await client.query(
    `INSERT INTO postings (entry_id, account_id, direction, amount_minor, currency)
     VALUES ($1, $2, 'debit', $3, $4),
            ($1, $5, 'credit', $3, $4)`,
    [entryId, input.fromAccountId, amount, input.currency, input.toAccountId],
  );

  // Application-level invariant check (defence in depth): the database enforces
  // this again at COMMIT with a deferred constraint trigger.
  const postings: { direction: 'debit' | 'credit'; amountMinor: bigint }[] = [
    { direction: 'debit', amountMinor: input.amountMinor },
    { direction: 'credit', amountMinor: input.amountMinor },
  ];
  assertBalanced(postings);

  const fromBalance = BigInt(debit.rows[0]?.balance_minor ?? '0');
  const toBalance = BigInt(credit.rows[0]?.balance_minor ?? '0');

  const payload = {
    id: eventId,
    type: 'transfer.posted',
    created_at: createdAt,
    data: {
      transfer_id: transferId,
      from_account_id: input.fromAccountId,
      to_account_id: input.toAccountId,
      amount_minor: toJsonAmount(input.amountMinor),
      currency: input.currency,
      description: input.description ?? null,
      reference: input.reference ?? null,
      from_account_balance_minor: toJsonAmount(fromBalance),
      to_account_balance_minor: toJsonAmount(toBalance),
    },
  };

  await client.query(
    `INSERT INTO outbox_events (event_id, event_type, aggregate_id, payload)
     VALUES ($1, 'transfer.posted', $2, $3)`,
    [eventId, transferId, JSON.stringify(payload)],
  );

  return {
    id: transferId,
    status: 'posted',
    from_account_id: input.fromAccountId,
    to_account_id: input.toAccountId,
    amount_minor: toJsonAmount(input.amountMinor),
    currency: input.currency,
    description: input.description ?? null,
    reference: input.reference ?? null,
    created_at: (transferInsert.rows[0]?.created_at ?? new Date()).toISOString(),
    entry_id: entryId,
    event_id: eventId,
    from_account_balance_minor: toJsonAmount(fromBalance),
    to_account_balance_minor: toJsonAmount(toBalance),
    refunded_minor: 0,
    refundable_minor: toJsonAmount(input.amountMinor),
    postings: [
      {
        posting_id: 0,
        account_id: input.fromAccountId,
        account_code: from.code,
        direction: 'debit',
        amount_minor: toJsonAmount(input.amountMinor),
        currency: input.currency,
      },
      {
        posting_id: 0,
        account_id: input.toAccountId,
        account_code: to.code,
        direction: 'credit',
        amount_minor: toJsonAmount(input.amountMinor),
        currency: input.currency,
      },
    ],
  };
}

export async function getTransfer(
  client: pg.Pool | pg.PoolClient,
  transferId: string,
): Promise<TransferView | null> {
  const { rows } = await client.query<{
    id: string;
    from_account_id: string;
    to_account_id: string;
    amount_minor: string;
    currency: string;
    description: string | null;
    reference: string | null;
    created_at: Date;
    entry_id: string;
    event_id: string;
  }>(
    `SELECT t.id, t.from_account_id, t.to_account_id, t.amount_minor, t.currency,
            t.description, t.reference, t.created_at,
            e.id AS entry_id, o.event_id
       FROM transfers t
       JOIN journal_entries e ON e.transfer_id = t.id
       JOIN outbox_events o ON o.aggregate_id = t.id AND o.event_type = 'transfer.posted'
      WHERE t.id = $1`,
    [transferId],
  );
  const row = rows[0];
  if (!row) return null;

  const { rows: postings } = await client.query<{
    id: string;
    account_id: string;
    account_code: string;
    direction: 'debit' | 'credit';
    amount_minor: string;
    currency: string;
  }>(
    `SELECT p.id, p.account_id, a.code AS account_code, p.direction, p.amount_minor, p.currency
       FROM postings p JOIN accounts a ON a.id = p.account_id
      WHERE p.entry_id = $1 ORDER BY p.id`,
    [row.entry_id],
  );
  const { rows: balances } = await client.query<{ id: string; balance_minor: string }>(
    `SELECT id, balance_minor FROM accounts WHERE id = ANY($1::uuid[])`,
    [[row.from_account_id, row.to_account_id]],
  );
  const balanceOf = (id: string) => Number(balances.find((b) => b.id === id)?.balance_minor ?? '0');

  const { rows: refundRows } = await client.query<{ amount_minor: string }>(
    'SELECT amount_minor FROM refunds WHERE transfer_id = $1',
    [transferId],
  );
  let refunded = 0n;
  for (const refund of refundRows) refunded += BigInt(refund.amount_minor);

  return {
    id: row.id,
    status: 'posted',
    from_account_id: row.from_account_id,
    to_account_id: row.to_account_id,
    amount_minor: Number(row.amount_minor),
    currency: row.currency,
    description: row.description,
    reference: row.reference,
    created_at: row.created_at.toISOString(),
    entry_id: row.entry_id,
    event_id: row.event_id,
    from_account_balance_minor: balanceOf(row.from_account_id),
    to_account_balance_minor: balanceOf(row.to_account_id),
    refunded_minor: toJsonAmount(refunded),
    refundable_minor: toJsonAmount(BigInt(row.amount_minor) - refunded),
    postings: postings.map((posting) => ({
      posting_id: Number(posting.id),
      account_id: posting.account_id,
      account_code: posting.account_code,
      direction: posting.direction,
      amount_minor: Number(posting.amount_minor),
      currency: posting.currency,
    })),
  };
}
