# ledgerline

An idempotent double-entry payments ledger API in TypeScript, PostgreSQL 16 and Fastify: idempotency keys, SERIALIZABLE posting with ordered row locks, holds and partial captures, refunds and reversals as compensating entries, a signed webhook outbox with retries, and reconciliation against a provider feed.

The application, migrations, tests, demo scripts and measured benchmarks are in [ledgerline/](ledgerline/). Start with [ledgerline/README.md](ledgerline/README.md).

```bash
cd ledgerline
npm ci
npm run db:local      # PostgreSQL 16 without Docker
npm run db:migrate
npm test
```
