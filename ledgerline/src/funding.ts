import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { runSerializable } from './db.js';
import { createAccount, executeTransfer, type AccountView, type TransferView } from './ledger.js';
import { ApiError } from './errors.js';

/** Accounts are created by code and reused, which makes seed/funding scripts idempotent. */
export async function ensureAccount(
  pool: pg.Pool,
  input: { code: string; currency: string; overdraftAllowedMinor?: bigint },
): Promise<AccountView> {
  const { rows } = await pool.query<{
    id: string;
    code: string;
    currency: string;
    balance_minor: string;
    reserved_minor: string;
    overdraft_allowed_minor: string;
    created_at: Date;
    updated_at: Date;
  }>('SELECT * FROM accounts WHERE code = $1', [input.code]);
  if (rows[0]) {
    const balance = BigInt(rows[0].balance_minor);
    const reserved = BigInt(rows[0].reserved_minor ?? '0');
    return {
      id: rows[0].id,
      code: rows[0].code,
      currency: rows[0].currency.trim(),
      balance_minor: Number(balance),
      balance_display: `${rows[0].balance_minor} ${rows[0].currency.trim()}`,
      reserved_minor: Number(reserved),
      available_minor: Number(balance + BigInt(rows[0].overdraft_allowed_minor) - reserved),
      overdraft_allowed_minor: Number(rows[0].overdraft_allowed_minor),
      created_at: rows[0].created_at.toISOString(),
      updated_at: rows[0].updated_at.toISOString(),
    };
  }
  try {
    return await createAccount(pool, input);
  } catch (error) {
    if (error instanceof ApiError && error.statusCode === 409) {
      return ensureAccount(pool, input);
    }
    throw error;
  }
}

/**
 * Fund an account from the external settlement account. This keeps the
 * double-entry invariant intact: opening balances are not conjured, they are
 * debited from an external counterparty that is allowed to run negative.
 */
export async function fundAccount(
  pool: pg.Pool,
  input: { code: string; amountMinor: bigint; currency: string },
): Promise<{ transfer: TransferView; account: AccountView }> {
  const settlement = await ensureAccount(pool, {
    code: `external_settlement_${input.currency.toLowerCase()}`,
    currency: input.currency,
    overdraftAllowedMinor: 9_000_000_000_000_000n,
  });
  const target = await ensureAccount(pool, { code: input.code, currency: input.currency });

  const { value } = await runSerializable(
    pool,
    async (client) => {
      const transfer = await executeTransfer(client, {
        fromAccountId: settlement.id,
        toAccountId: target.id,
        amountMinor: input.amountMinor,
        currency: input.currency,
        description: `funding ${input.code}`,
        reference: `funding:${input.code}`,
        idempotencyKey: `funding:${input.code}:${randomUUID()}`,
      });
      const { rows } = await client.query<{ balance_minor: string }>(
        'SELECT balance_minor FROM accounts WHERE id = $1',
        [target.id],
      );
      return { transfer, balance: rows[0]?.balance_minor ?? '0' };
    },
    { label: `fund ${input.code}` },
  );

  const account = await ensureAccount(pool, { code: input.code, currency: input.currency });
  return { transfer: value.transfer, account: { ...account, balance_minor: Number(value.balance) } };
}
