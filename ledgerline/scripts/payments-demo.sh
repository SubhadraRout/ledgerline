#!/usr/bin/env bash
# Payments demo: authorizations, partial captures, voids, refunds and reversals.
#
#   npm run db:local
#   npm run db:migrate
#   npm run dev            # or: npm run build && npm start
#   bash scripts/payments-demo.sh
#
# Every step below was executed against a running API; the README quotes this
# script's output.
set -euo pipefail

BASE_URL="${BASE_URL:-http://127.0.0.1:3000}"
RUN_ID="$(date +%s)"
PAYER_CODE="demo_payer_${RUN_ID}"
MERCHANT_CODE="demo_merchant_${RUN_ID}"

json_field() {
  node -e 'const v = JSON.parse(process.argv[1]); process.stdout.write(String(v[process.argv[2]] ?? ""))' "$1" "$2"
}

post() { # post <path> <idempotency-key> <json>
  curl -s -X POST "${BASE_URL}$1" -H 'content-type: application/json' \
    -H "Idempotency-Key: $2" -d "$3"
}

echo "== healthz =="
curl -s "${BASE_URL}/healthz"; echo

echo "== create a payer and a merchant =="
PAYER_JSON="$(curl -s -X POST "${BASE_URL}/v1/accounts" -H 'content-type: application/json' \
  -d "{\"code\":\"${PAYER_CODE}\",\"currency\":\"USD\"}")"
MERCHANT_JSON="$(curl -s -X POST "${BASE_URL}/v1/accounts" -H 'content-type: application/json' \
  -d "{\"code\":\"${MERCHANT_CODE}\",\"currency\":\"USD\"}")"
PAYER_ID="$(json_field "${PAYER_JSON}" id)"
MERCHANT_ID="$(json_field "${MERCHANT_JSON}" id)"
echo "payer:    ${PAYER_ID}"
echo "merchant: ${MERCHANT_ID}"

echo "== fund the payer with 100.00 USD through the ledger =="
npx tsx src/cli/fund.ts --code "${PAYER_CODE}" --amount 100.00 --currency USD >/dev/null
echo "funded"

echo "== authorize 60.00: held, not moved =="
AUTH_JSON="$(post /v1/authorizations "pay-auth-${RUN_ID}" \
  "{\"account_id\":\"${PAYER_ID}\",\"merchant_account_id\":\"${MERCHANT_ID}\",\"amount_minor\":6000,\"currency\":\"USD\",\"description\":\"order 5001\"}")"
AUTH_ID="$(json_field "${AUTH_JSON}" id)"
echo "${AUTH_JSON}"
curl -s "${BASE_URL}/v1/accounts/${PAYER_ID}/balance"; echo

echo "== capture 25.00 of the 60.00 =="
post "/v1/authorizations/${AUTH_ID}/captures" "pay-cap-1-${RUN_ID}" '{"amount_minor":2500}' \
  | node -e 'const v = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log(JSON.stringify({
    authorization: { status: v.authorization.status, captured_minor: v.authorization.captured_minor, remaining_minor: v.authorization.remaining_minor, account_reserved_minor: v.authorization.account_reserved_minor },
    transfer: { id: v.transfer.id, amount_minor: v.transfer.amount_minor } }, null, 2))'

echo "== capture the remaining 35.00 =="
post "/v1/authorizations/${AUTH_ID}/captures" "pay-cap-2-${RUN_ID}" '{}' \
  | node -e 'const v = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log(JSON.stringify({
    status: v.authorization.status, captured_minor: v.authorization.captured_minor,
    remaining_minor: v.authorization.remaining_minor, account_reserved_minor: v.authorization.account_reserved_minor }, null, 2))'

echo "== a second capture is refused =="
post "/v1/authorizations/${AUTH_ID}/captures" "pay-cap-3-${RUN_ID}" '{}' | head -c 300; echo

echo "== void an untouched 5.00 hold =="
VOID_AUTH_JSON="$(post /v1/authorizations "pay-auth-void-${RUN_ID}" \
  "{\"account_id\":\"${PAYER_ID}\",\"merchant_account_id\":\"${MERCHANT_ID}\",\"amount_minor\":500,\"currency\":\"USD\"}")"
VOID_AUTH_ID="$(json_field "${VOID_AUTH_JSON}" id)"
post "/v1/authorizations/${VOID_AUTH_ID}/void" "pay-void-${RUN_ID}" '{}' \
  | node -e 'const v = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log(JSON.stringify({ status: v.status, account_reserved_minor: v.account_reserved_minor }, null, 2))'

echo "== transfer 40.00, refund 15.00, then refund the rest =="
TRANSFER_JSON="$(post /v1/transfers "pay-tr-${RUN_ID}" \
  "{\"from_account_id\":\"${PAYER_ID}\",\"to_account_id\":\"${MERCHANT_ID}\",\"amount_minor\":4000,\"currency\":\"USD\",\"description\":\"invoice 5002\"}")"
TRANSFER_ID="$(json_field "${TRANSFER_JSON}" id)"
echo "transfer: ${TRANSFER_ID}"
post "/v1/transfers/${TRANSFER_ID}/refunds" "pay-rf-1-${RUN_ID}" '{"amount_minor":1500,"reason":"damaged item"}' \
  | node -e 'const v = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log(JSON.stringify({
    kind: v.kind, amount_minor: v.amount_minor, refunded_total_minor: v.refunded_total_minor,
    refundable_minor: v.refundable_minor, entry_id: v.entry_id }, null, 2))'
post "/v1/transfers/${TRANSFER_ID}/refunds" "pay-rf-2-${RUN_ID}" '{}' \
  | node -e 'const v = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log(JSON.stringify({
    kind: v.kind, amount_minor: v.amount_minor, refundable_minor: v.refundable_minor }, null, 2))'

echo "== reverse a 20.00 transfer in full =="
REVERSAL_TARGET="$(json_field "$(post /v1/transfers "pay-tr-2-${RUN_ID}" \
  "{\"from_account_id\":\"${PAYER_ID}\",\"to_account_id\":\"${MERCHANT_ID}\",\"amount_minor\":2000,\"currency\":\"USD\"}")" id)"
post "/v1/transfers/${REVERSAL_TARGET}/reversal" "pay-rev-${RUN_ID}" '{}' \
  | node -e 'const v = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log(JSON.stringify({ kind: v.kind, amount_minor: v.amount_minor, refundable_minor: v.refundable_minor }, null, 2))'

echo "== balances: ledger balance, held amount, spendable amount =="
curl -s "${BASE_URL}/v1/accounts/${PAYER_ID}/balance"; echo
curl -s "${BASE_URL}/v1/accounts/${MERCHANT_ID}/balance"; echo

echo "== the payer's entries, newest first (refunds credit, transfers debit) =="
curl -s "${BASE_URL}/v1/accounts/${PAYER_ID}/entries?limit=3"; echo

echo "== expire a 1-second authorization and release its hold =="
EXPIRE_AUTH="$(json_field "$(post /v1/authorizations "pay-auth-exp-${RUN_ID}" \
  "{\"account_id\":\"${PAYER_ID}\",\"merchant_account_id\":\"${MERCHANT_ID}\",\"amount_minor\":700,\"currency\":\"USD\",\"expires_in_seconds\":1}")" id)"
sleep 2
curl -s "${BASE_URL}/v1/accounts/${PAYER_ID}/balance"; echo
npx tsx src/cli/expire-authorizations.ts
curl -s "${BASE_URL}/v1/accounts/${PAYER_ID}/balance"; echo
echo "expired authorization: ${EXPIRE_AUTH}"
