# Webhook chaos report

Run `mxdmygic_f5773d` at 2026-12-07T19:00:49.763Z. One transfer of 1000 minor units, delivered to a receiver that deliberately fails.

| Attempt | Outcome recorded by the outbox | HTTP status | Duration (ms) | Receiver signature valid |
| --- | --- | --- | --- | --- |
| 1 | http_error | 500 | 4 | true |
| 2 | timeout | none | 304 | true |
| 3 | connection_error | none | 4 | true |
| 4 | succeeded | 200 | 4 | true |

Receiver applied 6 unique event(s) across both phases, total 5900 minor units. The phase-1 transfer was 1000 minor units; the rest are the hold, capture, refund and reversal events below.

Reconciliation after chaos: matched 1, missing_in_feed 0, missing_in_ledger 0, duplicated 0, difference 0 minor units.

## Events added with holds, captures, refunds and reversals

Each event below was dispatched on its own, so its own attempt counter walked the hostile receiver: attempt 1 returned 500, attempt 2 timed out, attempt 3 applied the effect and then destroyed the socket, attempt 4 succeeded.

| Event type | Attempts | Outcomes | HTTP statuses | Signature valid | Receiver effect (minor) | Outbox delivered |
| --- | --- | --- | --- | --- | --- | --- |
| authorization.held | 1, 2, 3, 4 | http_error, timeout, connection_error, succeeded | 500, none, none, 200 | true | 3000 | true |
| authorization.captured | 1, 2, 3, 4 | http_error, timeout, connection_error, succeeded | 500, none, none, 200 | true | 1000 | true |
| authorization.voided | 1, 2, 3, 4 | http_error, timeout, connection_error, succeeded | 500, none, none, 200 | true | 0 | true |
| transfer.refunded | 1, 2, 3, 4 | http_error, timeout, connection_error, succeeded | 500, none, none, 200 | true | 400 | true |
| transfer.reversed | 1, 2, 3, 4 | http_error, timeout, connection_error, succeeded | 500, none, none, 200 | true | 500 | true |

A forced duplicate delivery of `transfer.refunded` left the receiver's applied total at 5900 minor units (deduped by event id), so delivery is at-least-once and the effect stays exactly-once.

Verdict: all checks passed.
