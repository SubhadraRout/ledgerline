# Ledgerline

An idempotent double-entry payments ledger API in TypeScript, PostgreSQL 16 and Fastify. It moves money with exactly-once semantics: retries and concurrent duplicates create exactly one transfer, every journal entry is balanced in the database, every money movement emits one signed webhook from a transactional outbox, and a reconciliation job compares the ledger with an external provider feed.

This repository exists to demonstrate the primitives behind a payments API — idempotency keys, serialisable transactions, double-entry invariants, at-least-once webhook delivery with receiver-side dedupe, and reconciliation — with real tests, real concurrency, real failure injection and numbers measured on the machine that wrote them.

## Verified results

Every figure below came from an actual run on this repository, on a 2 vCPU / 4 GB Linux VM with Node v24.22.1 and PostgreSQL 16.16 (fsync on), with the API running in a single process.

| Check | Result |
| --- | --- |
| Test suite | 48 tests in 8 files, 48 passed, 0 failed |
| Coverage | 86.17% statements, 88.97% lines, 74.34% branches, 84.70% functions |
| Concurrency, 50 funded units | 100 parallel 1.00 transfers against a 50.00 balance: 50 committed, 50 refused with 402, final balances 0.00 and 50.00 |
| Concurrency, fully funded | 100 parallel transfers: 100 committed, 0 refused, final balances 0.00 and 100.00, 100 transfer rows |
| Idempotency | 20 concurrent identical requests: 20 responses with the same transfer id, 19 replays, 1 transfer row |
| Webhook chaos | 4 delivery attempts (500, timeout, lost response, success), 1 applied effect, ledger and provider feed matched |
| Load test | 98 requests/second, p50 285 ms, p99 3424 ms, 0.564% error rate |
| Reconciliation demo | 5 ledger transfers, 6 provider events, 2 duplicated, 2 missing from feed, 1 missing from ledger, 1 amount mismatch |

The machine-readable versions live in [docs/benchmarks.md](docs/benchmarks.md), [docs/reconciliation-report.md](docs/reconciliation-report.md) and [docs/webhook-chaos-report.md](docs/webhook-chaos-report.md).

## The problem

A payments API cannot afford "probably once". Three failures have to be handled together:

1. **The client retried.** The first request committed but the response was lost, so the client sends it again. The server must return the original result instead of moving money twice.
2. **Two requests raced.** Two spends of the same balance arrive at the same millisecond. Both read the old balance, both pass the check, the account goes negative.
3. **The webhook was delivered twice.** The receiver applied the payment, the acknowledgement was lost, the sender retried. The customer is credited twice or shipped two orders.

Ledgerline answers all three with mechanisms that hold at the database, not just in application code:

- idempotency records keyed by route and key, written in the same transaction as the money, with a fingerprint to reject key reuse;
- `SERIALIZABLE` transactions plus deterministic row locks plus an overdraft condition inside the `UPDATE` predicate, so a stale read can never authorise a debit;
- a transactional outbox plus HMAC-signed webhooks plus a receiver-side dedupe key, so delivery is at-least-once and the effect is exactly-once;
- database constraint triggers that abort a commit if an entry is unbalanced, a posting is negative, a currency does not match its account, or a cached balance drifts from its posting stream.

## Architecture

```mermaid
flowchart LR
  Client["API client"] -->|"POST /v1/transfers<br/>Idempotency-Key"| API["Fastify API<br/>src/app.ts"]
  API -->|"claim key"| Idem[(idempotency_keys)]
  API -->|"SERIALIZABLE transaction"| PG[(PostgreSQL 16)]
  PG --> Accounts[(accounts)]
  PG --> Entries[(journal_entries)]
  PG --> Postings[(postings)]
  PG --> Outbox[(outbox_events)]
  API -->|"201 + stored response<br/>same commit"| Client
  Dispatcher["Outbox dispatcher<br/>src/outbox.ts"] -->|"claim with FOR UPDATE SKIP LOCKED"| Outbox
  Dispatcher -->|"POST + HMAC-SHA256 signature"| Receiver["Webhook receiver<br/>dedupes on event id"]
  Dispatcher -->|"attempt log"| Deliveries[(webhook_deliveries)]
  Provider["Provider feed"] --> Feed[(provider_events)]
  Reconcile["Reconcile job<br/>src/reconcile.ts"] --> PG
  Reconcile --> Feed
  Reconcile --> Report["reports/*.json<br/>docs/reconciliation-report.md"]
```

One process serves HTTP; the outbox dispatcher and reconciliation job are CLIs so they can be scheduled independently. Nothing about the money path depends on the dispatcher: an event is in the outbox if and only if the transfer committed.

## Data model

All money is `bigint` minor units plus an ISO-4217 currency. There is no floating point column, and `src/money.ts` rejects fractional JSON amounts before they reach SQL.

| Table | Purpose | Key constraints |
| --- | --- | --- |
| `accounts` | Customer balances, one currency each | `balance_minor >= -overdraft_allowed_minor`, unique `code` |
| `transfers` | One money movement | `amount_minor > 0`, sender and receiver differ, unique partial index on `idempotency_key` |
| `journal_entries` | The accounting entry for a transfer | one entry per transfer, unique `transfer_id` |
| `postings` | Debit and credit lines | `amount_minor > 0`, `direction IN (debit, credit)`, currency equals account currency |
| `idempotency_keys` | Stored responses per route and key | primary key `(route, key)`, request fingerprint, TTL |
| `outbox_events` | Events written with the transfer | `event_id` unique, lease via `available_at`, attempt counter |
| `webhook_deliveries` | Delivery-attempt log | unique `(event_id, attempt)`, outcome and duration |
| `provider_events` | External feed for reconciliation | deliberately not unique, so duplicates are observable |

Customer accounts are credit-normal liability accounts: money owed to the customer increases on `credit` and decreases on `debit`. A transfer from Alice to Bob therefore debits Alice and credits Bob, and `balance_minor = sum(credits) - sum(debits)`.

Three deferred constraint triggers in [migrations/001_init.sql](migrations/001_init.sql) enforce the invariants at `COMMIT`:

- `postings_entry_balanced` fails the commit if `sum(debits) != sum(credits)` for an entry, or if an entry mixes currencies.
- `accounts_balance_matches_postings` fails the commit if `accounts.balance_minor` differs from that account's posting stream.
- `postings_currency_matches_account` fails the commit if a posting's currency differs from its account's currency.

The application checks the balance invariant again in `assertBalanced` before insert. The database is the final authority; tests write corrupt rows directly and assert that `COMMIT` raises.

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/healthz` | Liveness plus a database round trip, 503 when the database is unreachable |
| `POST` | `/v1/accounts` | Create an account by code, currency and optional overdraft allowance |
| `GET` | `/v1/accounts/:id/balance` | Current balance in minor units and display form |
| `GET` | `/v1/accounts/:id/entries` | Journal entries with their postings, paginated by `limit` and `offset` |
| `POST` | `/v1/transfers` | Move money atomically; requires `Idempotency-Key` |
| `GET` | `/v1/transfers/:id` | One transfer with its postings and current balances |

### curl walkthrough

These are the exact calls in [scripts/demo.sh](scripts/demo.sh), which was run end to end; the responses below are from that run. Set the two ids printed by the create calls:

```bash
curl -s -X POST http://127.0.0.1:3000/v1/accounts \
  -H 'content-type: application/json' \
  -d '{"code":"demo_alice_1796643926","currency":"USD"}'
# {"id":"abd13959-b341-4a84-8604-47fd1a3c8350","code":"demo_alice_1796643926","currency":"USD",
#  "balance_minor":0,"balance_display":"0.00 USD","overdraft_allowed_minor":0,...}

ALICE_ID=abd13959-b341-4a84-8604-47fd1a3c8350
BOB_ID=4856b99e-dfbc-4207-a2f5-e343399207ee

# Fund Alice from the external settlement account (a real double-entry transfer).
npx tsx src/cli/fund.ts --code alice --amount 250.00 --currency USD

# Move 100.00 USD. The same key returns the stored response instead of moving money again.
curl -s -i -X POST http://127.0.0.1:3000/v1/transfers \
  -H 'content-type: application/json' \
  -H 'Idempotency-Key: demo-key-1' \
  -d "{\"from_account_id\":\"$ALICE_ID\",\"to_account_id\":\"$BOB_ID\",\"amount_minor\":10000,\"currency\":\"USD\",\"description\":\"invoice 1042\"}"

# HTTP/1.1 201 Created
# ledgerline-serialization-retries: 0
# {"id":"...","status":"posted","amount_minor":10000,...}

# Retry the identical request: same body, HTTP 201, no second transfer.
curl -s -i -X POST http://127.0.0.1:3000/v1/transfers \
  -H 'content-type: application/json' \
  -H 'Idempotency-Key: demo-key-1' \
  -d "{\"from_account_id\":\"$ALICE_ID\",\"to_account_id\":\"$BOB_ID\",\"amount_minor\":10000,\"currency\":\"USD\",\"description\":\"invoice 1042\"}"
# HTTP/1.1 201 Created
# ledgerline-idempotent-replay: true

# Same key, different amount: refused.
# HTTP/1.1 409 Conflict
# {"error":{"type":"idempotency_error","code":"idempotency_key_reuse", ...}}

# Bob has 100.00 and tries to send 150.00.
# HTTP/1.1 402 Payment Required
# {"error":{"code":"insufficient_funds","details":{"available_minor":10000,"requested_minor":15000}}}

curl -s http://127.0.0.1:3000/v1/accounts/$ALICE_ID/balance
# {"balance_minor":5000,"balance_display":"50.00 USD", ...}

curl -s "http://127.0.0.1:3000/v1/accounts/$ALICE_ID/entries?limit=2"
# {"total_entries":5,"entries":[{"transfer_id":"...","postings":[
#   {"direction":"debit","amount_minor":3088,...},
#   {"direction":"credit","amount_minor":3088,...}],"net_amount_minor":-3088}, ...]}
```

The API answers with `400` for a missing `Idempotency-Key`, `400` for fractional amounts, `402` for insufficient funds, `404` for unknown accounts, `409` for key reuse and in-progress keys, `422` for currency mismatch or a self-transfer, `503` when a serialisable transaction exhausts its retry budget, and `500` never leaks SQL or connection details.

## Idempotency and exactly-once money movement

The protocol in [src/idempotency.ts](src/idempotency.ts) and [src/app.ts](src/app.ts):

1. **Claim.** `INSERT INTO idempotency_keys ... ON CONFLICT DO NOTHING` inside its own short transaction. Exactly one concurrent request wins; the claim is visible to the others before any money moves.
2. **Replay or refuse.** A loser reads the row: if it is `completed` and the request fingerprint matches, the stored status code and body are returned with `ledgerline-idempotent-replay: true`. If the fingerprint differs, `409 idempotency_key_reuse`. If the winner is still running, the loser waits up to five seconds for completion, then replays or returns `409 idempotency_in_progress`.
3. **Commit together.** The winner runs the transfer and writes the final response into the same transaction via `idempotency.complete(..., client)`. A stored response exists if and only if the posts committed.
4. **Release on failure.** An unexpected 5xx deletes the in-progress claim so a retry is allowed to run; deterministic 4xx failures are stored and replayed, so a retry cannot turn a refusal into a success.
5. **Expire.** Every key carries `expires_at` (24 hours by default). `npm run idempotency:cleanup` deletes expired rows, and an in-progress claim older than 60 seconds is treated as orphaned and reclaimed.

Two layers back this up. `transfers.idempotency_key` has a unique partial index, so even code that bypassed the idempotency table cannot create two transfers for one key. And the idempotency claim is committed before the money transaction starts, which is what makes concurrent duplicates visible to each other.

Measured: 20 concurrent identical requests produced 20 `201` responses, one distinct transfer id, one transfer row and 19 replays; the destination balance moved once.

## Concurrency: why SERIALIZABLE plus deterministic locks

`runSerializable` in [src/db.ts](src/db.ts) runs each transfer as `BEGIN ISOLATION LEVEL SERIALIZABLE`, retrying the whole block on `40001` (serialization failure) or `40P01` (deadlock) with bounded full-jitter exponential backoff, at most 16 attempts by default. On exhaustion it returns `503 serialization_conflict` — never a silent success.

Inside the transaction, [src/ledger.ts](src/ledger.ts) locks both account rows in ascending id order with `SELECT ... ORDER BY id FOR UPDATE`, then applies the debit with the overdraft rule in the predicate:

```sql
UPDATE accounts
   SET balance_minor = balance_minor - $2
 WHERE id = $1
   AND balance_minor - $2 >= -overdraft_allowed_minor
RETURNING balance_minor
```

Why this combination:

- The **conditional update** makes the overdraft rule a property of the row lock, not of a read-then-write window. Two concurrent debits cannot both pass a stale check, even if isolation were weakened.
- **Deterministic locking** removes deadlocks by construction and keeps the serialisable machinery from having to abort large numbers of conflicting transactions.
- **SERIALIZABLE** is the safety net for everything the locks do not cover (future read-then-write logic, multi-row invariants), and PostgreSQL's SSI aborts rather than returning a wrong answer.
- **Bounded retries with full jitter** were necessary in practice: with lockstep backoff, 5 of 100 requests exhausted their budget; after switching to random delays across an exponential window, 100 of 100 committed and the run got faster (3.36 s to 1.48 s on the same machine).

Measured results, printed by the tests themselves:

```json
{"scenario":"100 concurrent transfers, only 50 funded","requests":100,"succeeded":50,"refused":50,
 "other":{},"duration_ms":1483,"retries_reported":162,"from_final":0,"to_final":5000,"transfers_in_ledger":50}
{"scenario":"100 concurrent transfers, fully funded","requests":100,"succeeded":100,"refused":0,
 "other":{},"duration_ms":1941,"retries_reported":540,"from_final":0,"to_final":10000,"transfers_in_ledger":100}
```

The tests then assert what the numbers cannot fake: no account below its allowed floor, every journal entry in the database nets to zero, every materialised balance equals its posting stream, and the number of transfer rows equals the number of successful requests.

## Webhooks: outbox, signatures and the chaos test

The transfer transaction also inserts one `outbox_events` row. The dispatcher in [src/outbox.ts](src/outbox.ts) claims due events with `FOR UPDATE SKIP LOCKED`, leases them by pushing `available_at` forward, delivers outside the transaction, records every attempt in `webhook_deliveries`, and only then marks the event delivered. Failures back off exponentially from `WEBHOOK_BASE_DELAY_MS` and stop after `WEBHOOK_MAX_ATTEMPTS`.

Each delivery carries `Ledgerline-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<timestamp>.<raw body>">`, plus `Ledgerline-Event-Id` and `Ledgerline-Delivery-Attempt`. Receivers reject timestamps outside a five-minute tolerance, which blocks replay of an old signed body.

[scripts/chaos-receiver.ts](scripts/chaos-receiver.ts) is a hostile receiver: attempt 1 returns 500, attempt 2 sleeps past the dispatcher timeout, attempt 3 applies the effect and then destroys the socket so the acknowledgement is lost, attempt 4 returns 200. Its effects are keyed by event id, so a duplicate delivery is deduped.

Measured by `npm run chaos:webhooks`:

```json
{"attempt_numbers":[1,2,3,4],"signature_valid":true,
 "deliveries_applied":1,"effects_minor":1000,
 "outcomes":["http_error","timeout","connection_error","succeeded"]}
```

All six checks passed: every attempt was correctly signed, the outbox recorded the four outcomes, the event was delivered exactly once, the receiver applied the payment once, the receiver's total equals the ledger transfer, and reconciliation against a provider event reported `matched 1, difference 0`. A forced duplicate delivery afterwards left the effect count at one.

This is the exactly-once story in one line: delivery is at-least-once by design, and the receiver's dedupe key makes the effect exactly-once.

## Reconciliation

`npm run reconcile` compares `transfers` with `provider_events` and classifies each transfer as matched, missing from the feed, missing from the ledger, an amount mismatch, or duplicated. It writes `reports/reconciliation-<timestamp>.json` and [docs/reconciliation-report.md](docs/reconciliation-report.md). `--inject-demo-anomalies` seeds the four failure shapes into the feed so the report is not vacuous; `--from` and `--to` restrict the window.

Output from the recorded run (`npm run reconcile -- --inject-demo-anomalies`):

```text
Reconciliation summary
  ledger transfers        5
  provider feed events    6
  matched                 0
  missing from feed       2
  missing from ledger     1
  amount mismatches       1
  duplicated transfers    2
  repeated event ids      1
  ledger total (minor)    45000
  provider total (minor)  31773
  difference (minor)      13227
  result                  discrepancies found
```

Two transfers are missing from the feed by design: one internal funding transfer and one transfer the demo deliberately omits. A clean run against a fully seeded feed reports `matched 2` and `difference 0`, asserted by the reconciliation tests.

## How to run everything

Prerequisites: Node 22 or newer and PostgreSQL 16. Docker is optional.

### 1. PostgreSQL

With Docker Compose (the canonical setup in [docker-compose.yml](docker-compose.yml)):

```bash
docker compose up -d postgres
```

That file was not executed while authoring this repository because the authoring VM has no Docker daemon; it is the standard Compose definition for `postgres:16.6-bookworm` with a healthcheck and a volume. The database every number above was measured on was the second option, which needs no Docker and is verified:

```bash
npm run db:local     # starts PostgreSQL 16.16 from the embedded-postgres binaries in .pgdata on 127.0.0.1:55432
```

`npm run db:local -- stop`, `npm run db:local -- status` and `npm run db:local -- reset` manage it. It creates the `ledgerline` and `ledgerline_test` databases with trust authentication bound to loopback only.

### 2. Configure and install

```bash
cp .env.example .env          # defaults target 127.0.0.1:5432; for db:local use the 55432 URLs below
npm install
npm run db:migrate
```

With `npm run db:local`, set in `.env`:

```dotenv
DATABASE_URL=postgres://postgres@127.0.0.1:55432/ledgerline
TEST_DATABASE_URL=postgres://postgres@127.0.0.1:55432/ledgerline_test
```

Any other variable in [.env.example](.env.example) has a working default: port, host, log level, idempotency TTL, webhook URL, secret, timeout, backoff base, attempt cap, batch size and serialization retry budget.

### 3. Run the API and the demo

```bash
npm run dev                   # tsx watch src/server.ts on PORT, default 3000
bash scripts/demo.sh          # accounts, funding, replay, 409, 402, entries, reconcile, cleanup
```

For production-style execution:

```bash
npm run build
npm start                     # node dist/src/server.js
```

The compiled server was started and answered `GET /healthz` with `{"status":"ok","database":"ok","latency_ms":1.5}`. `SIGTERM` stops accepting connections, drains in-flight requests and only then closes the pool.

### 4. Tests and quality gates

```bash
npm run lint
npm run typecheck
npm test                      # Vitest against the real PostgreSQL in TEST_DATABASE_URL
npm run test:coverage
```

The suite migrates `TEST_DATABASE_URL` automatically, runs eight files sequentially, and needs no mocks for the database. `fileParallelism` is off on purpose: the concurrency and reconciliation tests assert exact balances.

### 5. Webhooks, load and reconciliation jobs

```bash
npm run chaos:webhooks        # full chaos run: signs, fails, retries, dedupes, reconciles
npm run outbox:dispatch       # drain pending events against WEBHOOK_URL
npm run chaos:receiver        # standalone hostile receiver on port 4000, useful for manual runs
npm run reconcile             # write reports/reconciliation-*.json and docs/reconciliation-report.md
npm run reconcile -- --inject-demo-anomalies
npm run idempotency:cleanup   # delete expired idempotency keys
npm run benchmark             # autocannon against a running API
```

`npm run outbox:dispatch` against a stopped receiver was also run: every event was attempted eight times, logged as `connection_error`, and left exhausted rather than silently dropped — the dead-letter signal a monitoring system would alert on.

## Tests and continuous integration

48 tests across eight files:

| File | Covers |
| --- | --- |
| `test/money.test.ts` | Minor-unit parsing, float rejection, zero-decimal currencies, formatting, JSON safety |
| `test/signature.test.ts` | HMAC signing, tampering, wrong secret, timestamp tolerance, request fingerprinting |
| `test/ledger.test.ts` | Transfers, balances, entries, overdraft, currency mismatch, idempotency header, and direct SQL attempts to break each database invariant |
| `test/idempotency.test.ts` | Sequential replay, key reuse 409, 20-way concurrent duplicates, stored 402, TTL cleanup |
| `test/concurrency.test.ts` | 100 parallel transfers with exact final balances, no negative accounts, no unbalanced entries, no balance drift |
| `test/webhooks.test.ts` | Chaos delivery, attempt log, signature validity, receiver dedupe, forced duplicate delivery, reconciliation after chaos |
| `test/reconcile.test.ts` | Matched, missing, duplicated, mismatched and orphaned provider events, report files |
| `test/migrate.test.ts` | Fresh-schema migration, idempotent re-run, unsafe schema name rejection |

`.github/workflows/ci.yml` runs on every push to `main` and every pull request: `npm ci`, lint, typecheck, create the test database, `npm run db:migrate`, `npm run test:coverage` and `npm run build` against a `postgres:16.6-bookworm` service container, then uploads the coverage report.

## Measured benchmarks

From `npm run benchmark`: 50 connections, 5 s warm-up, 20 s measured, one unique `Idempotency-Key` per request, 100 minor units per transfer, PostgreSQL fsync on.

| Metric | Value |
| --- | --- |
| Requests per second | 98 |
| Total requests | 1952 |
| Latency p50 | 285 ms |
| Latency p90 | 1069 ms |
| Latency p99 | 3424 ms |
| Latency max | 4631 ms |
| Successful responses | 1941 |
| Non-2xx responses | 11, all `503 serialization_conflict` |
| Error rate | 0.564% |

The ledger check after the run passed: source balance 999756000, destination 244000, total outflow 244000, and the 2024 transfers committed during the measured window summed to 202400 minor units. The difference between committed rows and observed 2xx responses (83) is requests autocannon abandoned at its deadline while the server was still committing them — precisely why a payments client must retry with the same key rather than assume failure.

Throughput is bounded by write serialisation on two hot account rows, not by HTTP: each request writes five rows, updates two accounts and stores an idempotency record in one durable transaction on a two-core machine. The full table, environment and interpretation are in [docs/benchmarks.md](docs/benchmarks.md).

## Limitations

- Single currency per transfer. No FX conversion, no cross-currency postings, no currency-specific rounding beyond zero-decimal handling in `src/money.ts`.
- Accounts are credit-normal liability accounts and funding comes from an `external_settlement_<currency>` account with a large allowed overdraft. That is a faithful double-entry model of an external counterparty, not a real deposit rail.
- No authentication or authorisation. Idempotency keys are global per route, not scoped per merchant or API key.
- The dispatcher and reconciliation job are CLIs meant to be run by a scheduler; there is no built-in scheduler, metrics endpoint or alerting.
- Webhook ordering is not guaranteed across events, only delivery and dedupe per event.
- 11 of 1952 requests under 50-way contention returned `503`; the correct client behaviour is to retry with the same `Idempotency-Key`, which the API makes safe. A production system would also add account-level sharding or a command queue to raise throughput.
- `SERIALIZABLE` with a hot-row lock serialises writes per account pair, so throughput scales with account partitioning rather than with CPUs alone.
- The local PostgreSQL cluster used for development has fsync on but no streaming replica, failover or backup policy. Docker Compose data lives in a named volume, not a managed database.
- Reconciliation compares by transfer identifier and amount. It does not match on provider-side settlement dates or fees, and it writes files rather than rows to a warehouse.

## Author

Subhadra Rout
B.Tech Computer Science and Engineering, Silicon University, Bhubaneswar, 2027 batch
Email: tosubhadra24@gmail.com
LinkedIn: https://www.linkedin.com/in/subhadra-r-24m2006/
GitHub: https://github.com/SubhadraRout
