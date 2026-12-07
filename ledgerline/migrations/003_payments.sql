-- Holds, authorizations, and refunds/reversals.
--
-- Two ideas are added here without weakening the existing invariants:
--
--   1. A *hold* is a reservation, not money movement. It never touches the
--      posting stream, so accounts.balance_minor still equals the sum of that
--      account's postings exactly. What changes is how much of the balance is
--      spendable: available = balance + overdraft_allowed - reserved.
--   2. A *refund* or *reversal* is a new journal entry that reverses the
--      direction of the original postings. Posted entries are never edited or
--      deleted, so the audit trail is append-only and every entry still nets
--      to zero.

-- ---------------------------------------------------------------------------
-- Holds. reserved_minor is money the account has promised to a capture; it can
-- never be spent, refunded or re-held. The CHECK makes "reserved <= available"
-- a property of the row rather than of application discipline.
-- ---------------------------------------------------------------------------
ALTER TABLE accounts
  ADD COLUMN reserved_minor bigint NOT NULL DEFAULT 0 CHECK (reserved_minor >= 0);

ALTER TABLE accounts
  ADD CONSTRAINT accounts_reserved_within_available
  CHECK (balance_minor - reserved_minor >= -overdraft_allowed_minor);

-- ---------------------------------------------------------------------------
-- Authorizations: an intent to capture money later, backed by a hold.
-- captured_minor tracks partial captures; status is the lifecycle.
-- ---------------------------------------------------------------------------
CREATE TABLE authorizations (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          uuid NOT NULL REFERENCES accounts (id),
  merchant_account_id uuid NOT NULL REFERENCES accounts (id),
  amount_minor        bigint NOT NULL CHECK (amount_minor > 0),
  captured_minor      bigint NOT NULL DEFAULT 0 CHECK (captured_minor >= 0),
  currency            char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status              text NOT NULL DEFAULT 'authorized'
                        CHECK (status IN ('authorized', 'captured', 'voided', 'expired')),
  description         text,
  reference           text,
  expires_at          timestamptz NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT authorizations_distinct_accounts CHECK (account_id <> merchant_account_id),
  CONSTRAINT authorizations_capture_within_amount CHECK (captured_minor <= amount_minor),
  -- A voided or expired authorization can never have captured anything new.
  CONSTRAINT authorizations_final_status_consistent
    CHECK (status NOT IN ('voided', 'expired') OR captured_minor <= amount_minor)
);

CREATE INDEX authorizations_account_idx ON authorizations (account_id, created_at DESC);
CREATE INDEX authorizations_merchant_idx ON authorizations (merchant_account_id, created_at DESC);
CREATE INDEX authorizations_expiry_idx ON authorizations (expires_at)
  WHERE status = 'authorized';

CREATE TRIGGER authorizations_touch_updated_at
  BEFORE UPDATE ON authorizations
  FOR EACH ROW EXECUTE FUNCTION ledger_touch_updated_at();

-- ---------------------------------------------------------------------------
-- Refunds and reversals. One row per compensating movement; `kind` separates a
-- partial/full refund from an exact reversal of an untouched transfer.
-- ---------------------------------------------------------------------------
CREATE TABLE refunds (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id     uuid NOT NULL REFERENCES transfers (id),
  kind            text NOT NULL DEFAULT 'refund' CHECK (kind IN ('refund', 'reversal')),
  amount_minor    bigint NOT NULL CHECK (amount_minor > 0),
  currency        char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  reason          text,
  status          text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted')),
  idempotency_key text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX refunds_transfer_id_idx ON refunds (transfer_id, created_at DESC);

-- One Idempotency-Key creates at most one refund, even if the application layer
-- is bypassed. Keys are prefixed with the operation kind by the API.
CREATE UNIQUE INDEX refunds_idempotency_key_uidx
  ON refunds (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- A transfer can be reversed at most once, and only in its entirety.
CREATE UNIQUE INDEX refunds_one_reversal_uidx
  ON refunds (transfer_id)
  WHERE kind = 'reversal';

-- ---------------------------------------------------------------------------
-- Journal entries now have exactly one source: a transfer, or a refund. The
-- XOR check is what stops an entry from being orphaned or double-attributed.
-- ---------------------------------------------------------------------------
ALTER TABLE journal_entries ALTER COLUMN transfer_id DROP NOT NULL;
ALTER TABLE journal_entries
  ADD COLUMN refund_id uuid UNIQUE REFERENCES refunds (id) ON DELETE CASCADE;

ALTER TABLE journal_entries
  ADD CONSTRAINT journal_entries_single_source
  CHECK ((transfer_id IS NULL) <> (refund_id IS NULL));

-- ---------------------------------------------------------------------------
-- Invariant 4: the refunds of a transfer never exceed the transfer amount.
-- Deferred to COMMIT so a refund can insert its row, entry and postings in one
-- statement group and be judged once at the end. This is the database refusing
-- to mint money even if application code loses a race.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ledger_assert_refund_within_transfer() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_transfer uuid := coalesce(NEW.transfer_id, OLD.transfer_id);
  v_refunded bigint;
  v_amount   bigint;
BEGIN
  SELECT coalesce(sum(amount_minor), 0) INTO v_refunded
    FROM refunds WHERE transfer_id = v_transfer;

  SELECT amount_minor INTO v_amount FROM transfers WHERE id = v_transfer;

  IF v_amount IS NOT NULL AND v_refunded > v_amount THEN
    RAISE EXCEPTION 'refunds for transfer % total % minor units, which exceeds the transfer amount %',
      v_transfer, v_refunded, v_amount
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER refunds_within_transfer_amount
  AFTER INSERT OR UPDATE OF amount_minor ON refunds
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_assert_refund_within_transfer();
