# Webhook chaos report

Run `mxd6mna9_256673` at 2026-12-07T11:23:42.570Z. One transfer of 1000 minor units, delivered to a receiver that deliberately fails.

| Attempt | Outcome recorded by the outbox | HTTP status | Duration (ms) | Receiver signature valid |
| --- | --- | --- | --- | --- |
| 1 | http_error | 500 | 4 | true |
| 2 | timeout | none | 304 | true |
| 3 | connection_error | none | 4 | true |
| 4 | succeeded | 200 | 4 | true |

Receiver applied 1 unique event(s), total 1000 minor units. Ledger transfer amount: 1000 minor units.

Reconciliation after chaos: matched 1, missing_in_feed 0, missing_in_ledger 0, duplicated 0, difference 0 minor units.

Verdict: all checks passed.
