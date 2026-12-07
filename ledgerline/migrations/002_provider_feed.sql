-- External provider feed used by the reconciliation job.
--
-- Deliberately no unique constraint on provider_event_id or transfer_id:
-- reconciliation has to be able to observe a duplicated provider message and
-- report it rather than having ingestion silently absorb it.

CREATE TABLE provider_events (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider_event_id text NOT NULL,
  transfer_id       uuid,
  amount_minor      bigint NOT NULL CHECK (amount_minor > 0),
  currency          char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  occurred_at       timestamptz NOT NULL,
  ingested_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX provider_events_transfer_id_idx ON provider_events (transfer_id);
CREATE INDEX provider_events_provider_event_id_idx ON provider_events (provider_event_id);
