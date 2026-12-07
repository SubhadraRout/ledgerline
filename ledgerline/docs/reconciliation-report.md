# Reconciliation report

Generated at 2026-12-07T11:45:29.018Z by `npm run reconcile` (ledger vs external provider feed).

| Check | Count |
| --- | --- |
| Ledger transfers | 5 |
| Provider feed events | 6 |
| Matched (amount and currency agree) | 0 |
| Missing from provider feed | 2 |
| In provider feed but missing from ledger | 1 |
| Amount or currency mismatch | 1 |
| Duplicated provider messages for one transfer | 2 |
| Repeated provider event ids | 1 |
| Ledger total (minor units) | 45000 |
| Provider total (minor units) | 31773 |
| Difference (minor units) | 13227 |

Result: discrepancies found

## Missing from provider feed

- transfer `3076725c-fec8-49f7-a81c-86c80af9e7d6` 25000 USD
- transfer `f475f76b-c8f4-4fdb-8499-453172e98cf9` 1234 USD

## In provider feed, missing from ledger

- provider event `demo_evt_orphan` (transfer none) 4242 USD

## Amount mismatches

- transfer `0a838b98-7c92-4ceb-92f8-a5abc98ca25d`: ledger 10000, provider 9999 USD

## Duplicated transfers

- transfer `f5316a52-78b5-43d7-9000-a38012c57969`: demo_evt_dup_1, demo_evt_dup_2
- transfer `6f23f0c7-e766-499a-b24d-70a63ac5aaf7`: demo_evt_strong, demo_evt_strong

## Repeated provider event ids

- `demo_evt_strong` appears 2 times
