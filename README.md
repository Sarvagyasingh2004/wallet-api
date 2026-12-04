# Wallet API

A small TypeScript and Express API for wallets with balances in Indian paise. SQLite stores balances and idempotency results.

## Run locally

Use Node.js 24.12+ on the 24 LTS line and npm. Generate a local token once and keep `.env` private.

```sh
npm ci
(umask 077; set -C; printf 'WALLET_API_TOKEN=%s\n' "$(node -p "require('node:crypto').randomBytes(32).toString('hex')")" > .env)
npm start
```

The API listens on `http://127.0.0.1:3000` and stores data in `./data/wallet.sqlite` by default. Set `PORT` or `WALLET_DB_PATH` in `.env` to override those defaults. You can also supply the token in the process environment.

## API

Send `Authorization: Bearer <token>` with every request. Every `POST` also requires an `Idempotency-Key` of 1–128 ASCII letters, digits, or `. _ ~ -` characters. Generate a fresh UUID for each new operation. Send JSON as `application/json`.

| Method and path | JSON body | Success |
| --- | --- | --- |
| `POST /accounts` | Empty or `{}` | `201` with `{ id, balancePaise }` and a `Location` header |
| `GET /accounts/:id` | Empty | `200` with `{ id, balancePaise }` |
| `POST /accounts/:id/deposits` | `{ "amountPaise": 500 }` | `200` with the updated account |
| `POST /transfers` | `{ "fromAccountId": "<uuid>", "toAccountId": "<uuid>", "amountPaise": 125 }` | `200` with `{ from, to }`, each an updated account |

Amounts must be positive safe integers. New accounts start at zero. Errors use `{"error":{"code":"…","message":"…"}}`.

| Status | Meaning |
| --- | --- |
| `400` | Invalid request, such as a bad amount, account ID, or idempotency key |
| `401` | Missing or invalid bearer token |
| `404` | Account or route was not found |
| `409` | Insufficient funds, destination balance overflow, or idempotency key conflict |
| `413` | Request body exceeds 4 KiB |
| `415` | Unsupported content type, encoding, or charset |
| `429` | Rate limit reached. Wait for `Retry-After`. |
| `503` | SQLite is busy. Wait for `Retry-After` and retry with the same key. |

### Try it

Run these commands in a second terminal from the project directory.

```sh
token="$(sed -n 's/^WALLET_API_TOKEN=//p' .env)"
base=http://127.0.0.1:3000
api() { curl --fail-with-body -sS -w '\n' -H "Authorization: Bearer $token" "$@"; }
new_key() { node -p "require('node:crypto').randomUUID()"; }
create_account() {
  api -X POST -H "Idempotency-Key: $(new_key)" "$base/accounts" |
    node -pe "JSON.parse(require('node:fs').readFileSync(0, 'utf8')).id"
}

from=$(create_account)
to=$(create_account)
api -X POST "$base/accounts/$from/deposits" -H "Idempotency-Key: $(new_key)" \
  -H 'Content-Type: application/json' -d '{"amountPaise":500}'

transfer_key=$(new_key)
transfer() {
  api -X POST "$base/transfers" -H "Idempotency-Key: $transfer_key" \
    -H 'Content-Type: application/json' \
    -d "{\"fromAccountId\":\"$from\",\"toAccountId\":\"$to\",\"amountPaise\":125}"
}
transfer
transfer
api "$base/accounts/$from"
api "$base/accounts/$to"
```

The two transfer calls return the same response. The final balances are 375 and 125 paise.

## Transactions, retries, and security

- Each write starts with `BEGIN IMMEDIATE`. SQLite serializes writers before the app reads balances or checks the idempotency key. The debit, credit, and saved response commit together. If a write fails, the transaction rolls back. The database also enforces non-negative integer balances.
- If a response is lost, retry with the same key and payload. The API returns the original status and body with `Idempotency-Replayed: true`, even after a restart. A key reused with another endpoint or different validated values returns `409`. Business decisions such as insufficient funds are saved with the key, so a new attempt after a deposit needs a fresh key.
- Rate limits and temporary failures allow a retry with the original key. Honor `Retry-After` for `429` or `503` and use backoff with jitter if repeated attempts fail. SQLite waits up to 250 ms for the write lock. Idempotency records are retained for the lifetime of the database.
- The API rate-limits each client IP to 120 requests per minute before authentication. The counter lives in each server process. The server binds to loopback, uses a constant-time bearer-token comparison, caps headers and JSON bodies, sets security headers, disables response caching, and uses parameterized SQL. A remote deployment should put TLS in front of the service and configure proxy trust and a shared rate limiter for its topology.

## Checks

```sh
npm test
npm run typecheck
```

The HTTP tests cover a successful transfer, an overdraft refusal, concurrent transfers, durable retries, rollback after a failed credit, database lock contention, authentication, rate limiting, and amount limits.

## What I would change next

The service token grants access to every wallet. Before exposing the API to multiple clients, I would add per-client identities and account ownership checks so each client can only read and move funds from accounts it is authorized to use.
