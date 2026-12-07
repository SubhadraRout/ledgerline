#!/usr/bin/env bash
# End-to-end demo against a running API.
#
#   npm run db:reset -- --yes
#   npm run dev            # in another terminal
#   bash scripts/demo.sh
#
# Creates two accounts, funds one through the ledger, shows idempotent replay,
# key-reuse rejection, an overdraft refusal, then reconciles against a provider
# feed with deliberate anomalies.
set -euo pipefail

BASE_URL="${BASE_URL:-http://127.0.0.1:3000}"
RUN_ID="$(date +%s)"
ALICE_CODE="demo_alice_${RUN_ID}"
BOB_CODE="demo_bob_${RUN_ID}"

json_field() {
  node -e 'const v = JSON.parse(process.argv[1]); process.stdout.write(String(v[process.argv[2]] ?? ""))' "$1" "$2"
}

echo "== healthz =="
curl -s "${BASE_URL}/healthz"; echo

echo "== create two accounts =="
ALICE_JSON="$(curl -s -X POST "${BASE_URL}/v1/accounts" \
  -H 'content-type: application/json' \
  -d "{\"code\":\"${ALICE_CODE}\",\"currency\":\"USD\"}")"
BOB_JSON="$(curl -s -X POST "${BASE_URL}/v1/accounts" \
  -H 'content-type: application/json' \
  -d "{\"code\":\"${BOB_CODE}\",\"currency\":\"USD\"}")"
ALICE_ID="$(json_field "${ALICE_JSON}" id)"
BOB_ID="$(json_field "${BOB_JSON}" id)"
echo "alice: ${ALICE_ID}"
echo "bob:   ${BOB_ID}"

echo "== fund alice with 250.00 USD from the external settlement account =="
npx tsx src/cli/fund.ts --code "${ALICE_CODE}" --amount 250.00 --currency USD

echo "== transfer 100.00 USD, twice with the same Idempotency-Key =="
KEY="demo-key-${RUN_ID}"
BODY="{\"from_account_id\":\"${ALICE_ID}\",\"to_account_id\":\"${BOB_ID}\",\"amount_minor\":10000,\"currency\":\"USD\",\"description\":\"invoice 1042\"}"
echo "-- first attempt"
curl -s -i -X POST "${BASE_URL}/v1/transfers" -H 'content-type: application/json' \
  -H "Idempotency-Key: ${KEY}" -d "${BODY}" | sed -n '1,8p'
echo "-- retry with the same key (look for ledgerline-idempotent-replay: true)"
curl -s -i -X POST "${BASE_URL}/v1/transfers" -H 'content-type: application/json' \
  -H "Idempotency-Key: ${KEY}" -d "${BODY}" | sed -n '1,8p'

echo "== same key, different body: 409 =="
curl -s -i -X POST "${BASE_URL}/v1/transfers" -H 'content-type: application/json' \
  -H "Idempotency-Key: ${KEY}" \
  -d "{\"from_account_id\":\"${ALICE_ID}\",\"to_account_id\":\"${BOB_ID}\",\"amount_minor\":20000,\"currency\":\"USD\"}" \
  | sed -n '1,12p'

echo "== overdraft: bob has 100.00 and tries to send 150.00 =="
curl -s -i -X POST "${BASE_URL}/v1/transfers" -H 'content-type: application/json' \
  -H "Idempotency-Key: demo-overdraft-${RUN_ID}" \
  -d "{\"from_account_id\":\"${BOB_ID}\",\"to_account_id\":\"${ALICE_ID}\",\"amount_minor\":15000,\"currency\":\"USD\"}" \
  | sed -n '1,12p'

echo "== three more transfers for the reconciliation demo =="
for amount in 1234 5678 3088; do
  curl -s -X POST "${BASE_URL}/v1/transfers" -H 'content-type: application/json' \
    -H "Idempotency-Key: demo-extra-${RUN_ID}-${amount}" \
    -d "{\"from_account_id\":\"${ALICE_ID}\",\"to_account_id\":\"${BOB_ID}\",\"amount_minor\":${amount},\"currency\":\"USD\"}" \
    -o /dev/null -w "transfer ${amount} minor units -> HTTP %{http_code}\n"
done

echo "== balances =="
curl -s "${BASE_URL}/v1/accounts/${ALICE_ID}/balance"; echo
curl -s "${BASE_URL}/v1/accounts/${BOB_ID}/balance"; echo

echo "== alice's journal entries (first page) =="
curl -s "${BASE_URL}/v1/accounts/${ALICE_ID}/entries?limit=2"; echo

echo "== reconcile against the provider feed, with injected anomalies =="
npx tsx src/cli/reconcile.ts --inject-demo-anomalies || true

echo "== delete expired idempotency keys =="
npx tsx src/cli/cleanup-idempotency.ts
