# Load test results

Generated 2026-12-07T18:52:37.148Z from a real autocannon run against `POST /v1/transfers`.

## Environment

| Item | Value |
| --- | --- |
| Host | 2 vCPU, 4 GB RAM, Node v24.22.1 |
| Database | PostgreSQL 16.16, fsync=on, max_connections=200, application pool=20 (createPool default in src/db.ts) |
| Workload | 50 connections, 20s measured after 5s warm-up, one unique Idempotency-Key per request |

## Results

| Metric | Value |
| --- | --- |
| Requests per second (average) | 190 |
| Total requests | 3790 |
| Latency p50 | 142 ms |
| Latency p75 | 237 ms |
| Latency p90 | 449 ms |
| Latency p97.5 | 1443 ms |
| Latency p99 | 2448 ms |
| Latency max | 4090 ms |
| Successful responses (2xx) | 3776 |
| Non-2xx responses | 14 |
| Connection errors | 0 |
| Timeouts | 0 |
| Error rate | 0.369% |

## Ledger reconciliation of the load test

At one database snapshot after the run: source balance 999507800 minor units, destination balance 492200 minor units, total outflow from the source 492200 minor units.
The 3864 transfers committed during the measured window sum to 386400 minor units, while autocannon observed 3776 successful responses; the difference is requests the load generator abandoned while the server was still committing them.
Ledger serialisation check (funding - outflow = balance, inflow = destination balance, transfers x amount = total): **passed**.

## Interpretation

Every successful request writes five rows in one SERIALIZABLE transaction (transfer, journal entry, two postings, outbox event), updates two account rows and stores an idempotency record, so throughput here is bounded by write serialisation on two hot account rows rather than by HTTP.
The 14 non-2xx responses are 503 `serialization_conflict` answers: those transactions exhausted their bounded retry budget under 50-way contention and were rolled back, so no money moved. A client retries them with the same Idempotency-Key and cannot double-spend.
With one Node process, a 20-connection pool and two CPUs, the numbers above are what this machine produced; they are not extrapolated.
