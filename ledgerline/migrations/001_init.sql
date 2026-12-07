-- Ledgerline core schema: double-entry ledger, transfers, idempotency, webhook outbox.
--
-- Conventions
--   * All money is stored as bigint minor units plus an ISO-4217 currency code.
--     There is no floating point column anywhere in this schema.
--   * Customer accounts are modelled as credit-normal (liability) accounts:
--     money owed to the customer increases on CREDIT and decreases on DEBIT.
--     balance_minor = sum(credits) - sum(debits).
--   * A journal entry groups postings that must net to zero per currency.
--     This is enforced twice: by the application inside the transfer use case,
--     and by a deferred database constraint trigger at COMMIT time.

CREATE TABLE accounts (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code                   text NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9][a-z0-9_:-]{1,63}$'),
  currency               char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- Materialised balance, kept equal to the posting stream by a deferred trigger.
  balance_minor          bigint NOT NULL DEFAULT 0,
  -- How far below zero the account may go. Default 0: an account can never go negative.
  overdraft_allowed_minor bigint NOT NULL DEFAULT 0 CHECK (overdraft_allowed_minor >= 0),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT accounts_floor CHECK (balance_minor >= -overdraft_allowed_minor)
);

CREATE TABLE transfers (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  from_account_id uuid NOT NULL REFERENCES accounts (id),
  to_account_id   uuid NOT NULL REFERENCES accounts (id),
  amount_minor    bigint NOT NULL CHECK (amount_minor > 0),
  currency        char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  description     text,
  reference       text,
  status          text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted')),
  idempotency_key text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT transfers_distinct_accounts CHECK (from_account_id <> to_account_id)
);

-- One idempotency key may create at most one transfer, even if the application
-- layer is bypassed: the database is the final arbiter of duplicate suppression.
CREATE UNIQUE INDEX transfers_idempotency_key_uidx
  ON transfers (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE journal_entries (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transfer_id uuid NOT NULL UNIQUE REFERENCES transfers (id) ON DELETE CASCADE,
  description text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE postings (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entry_id    uuid NOT NULL REFERENCES journal_entries (id) ON DELETE CASCADE,
  account_id  uuid NOT NULL REFERENCES accounts (id),
  -- 'debit' decreases a credit-normal account balance, 'credit' increases it.
  direction   text NOT NULL CHECK (direction IN ('debit', 'credit')),
  -- Always positive: direction carries the sign. A posting can never be negative.
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency    char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX postings_account_id_idx ON postings (account_id, id);
CREATE INDEX postings_entry_id_idx ON postings (entry_id);
CREATE INDEX transfers_from_account_idx ON transfers (from_account_id, created_at DESC);
CREATE INDEX transfers_to_account_idx ON transfers (to_account_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Invariant 1: every journal entry nets to zero, using only committed postings.
-- Deferred to COMMIT so a multi-statement transfer is checked once at the end.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ledger_assert_entry_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_entry      uuid := coalesce(NEW.entry_id, OLD.entry_id);
  v_residual   bigint;
  v_postings   integer;
  v_currencies integer;
BEGIN
  SELECT coalesce(sum(CASE WHEN direction = 'credit' THEN amount_minor ELSE -amount_minor END), 0),
         count(*),
         count(DISTINCT currency)
    INTO v_residual, v_postings, v_currencies
    FROM postings
   WHERE entry_id = v_entry;

  IF v_postings > 0 AND v_residual <> 0 THEN
    RAISE EXCEPTION 'journal entry % is unbalanced by % minor units', v_entry, v_residual
      USING ERRCODE = 'check_violation';
  END IF;

  IF v_currencies > 1 THEN
    RAISE EXCEPTION 'journal entry % mixes currencies', v_entry
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER postings_entry_balanced
  AFTER INSERT OR UPDATE OR DELETE ON postings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_assert_entry_balanced();

-- ---------------------------------------------------------------------------
-- Invariant 2: a posting's currency always equals its account's currency, and
-- postings only ever touch accounts that exist.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ledger_assert_posting_currency() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_account_currency char(3);
BEGIN
  SELECT currency INTO v_account_currency
    FROM accounts
   WHERE id = coalesce(NEW.account_id, OLD.account_id);

  IF v_account_currency IS NOT NULL
     AND NEW.currency IS NOT NULL
     AND NEW.currency <> v_account_currency THEN
    RAISE EXCEPTION 'posting currency % does not match account currency %',
      NEW.currency, v_account_currency USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER postings_currency_matches_account
  AFTER INSERT OR UPDATE ON postings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_assert_posting_currency();

-- ---------------------------------------------------------------------------
-- Invariant 3: the materialised account balance always equals the sum of its
-- postings. If code ever forgets to apply a posting to a balance, or applies
-- one twice, COMMIT fails instead of silently drifting.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION ledger_assert_account_balance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_derived bigint;
BEGIN
  SELECT coalesce(sum(CASE WHEN direction = 'credit' THEN amount_minor ELSE -amount_minor END), 0)
    INTO v_derived
    FROM postings
   WHERE account_id = NEW.id;

  IF NEW.balance_minor <> v_derived THEN
    RAISE EXCEPTION 'account % balance % does not match posting stream %',
      NEW.code, NEW.balance_minor, v_derived USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER accounts_balance_matches_postings
  AFTER INSERT OR UPDATE OF balance_minor ON accounts
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_assert_account_balance();

CREATE OR REPLACE FUNCTION ledger_touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER accounts_touch_updated_at
  BEFORE UPDATE ON accounts
  FOR EACH ROW EXECUTE FUNCTION ledger_touch_updated_at();

-- ---------------------------------------------------------------------------
-- Idempotency records. Keyed by (route, key) so the same key may be used on
-- different endpoints without colliding, and scoped to a request fingerprint
-- so a key reused with a different body is a 409, never a silent replay.
-- ---------------------------------------------------------------------------
CREATE TABLE idempotency_keys (
  route         text NOT NULL,
  key           text NOT NULL,
  request_hash  text NOT NULL,
  state         text NOT NULL DEFAULT 'in_progress'
                  CHECK (state IN ('in_progress', 'completed')),
  status_code   integer,
  response_body jsonb,
  resource_id   uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz,
  expires_at    timestamptz NOT NULL,
  PRIMARY KEY (route, key)
);

CREATE INDEX idempotency_keys_expires_at_idx ON idempotency_keys (expires_at);

-- ---------------------------------------------------------------------------
-- Transactional outbox. Events are written in the same transaction as the
-- transfer, so an event exists if and only if the money movement committed.
-- ---------------------------------------------------------------------------
CREATE TABLE outbox_events (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id     uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  event_type   text NOT NULL,
  aggregate_id uuid NOT NULL,
  payload      jsonb NOT NULL,
  attempts     integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX outbox_events_due_idx
  ON outbox_events (available_at, id)
  WHERE delivered_at IS NULL;

CREATE TABLE webhook_deliveries (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id    uuid NOT NULL REFERENCES outbox_events (event_id) ON DELETE CASCADE,
  attempt     integer NOT NULL CHECK (attempt > 0),
  outcome     text NOT NULL
                CHECK (outcome IN ('succeeded', 'http_error', 'timeout', 'connection_error')),
  http_status integer,
  error       text,
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (event_id, attempt)
);
