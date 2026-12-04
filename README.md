# Wallet API

Create accounts, deposit paise, transfer paise, and read balances. The API uses plain JavaScript, Express, and SQLite.

## Run locally

Use Node.js 24 LTS (24.12 or later). From the project folder, run these commands.

```sh
npm ci
npm run setup
npm start
```

`npm run setup` creates a private `.env` file with a local API token. It keeps an existing file. After setup, `npm start` is the only command needed to launch the API.

The server listens on `http://127.0.0.1:3000`. SQLite saves balances and retry records in `data/wallet.sqlite`. You can set `PORT` or `WALLET_DB_PATH` in `.env`.

## Try the API

Send `Authorization: Bearer <token>` on every request. On every `POST`, also send an `Idempotency-Key`. Use a fresh UUID for each new operation and reuse that key to retry the same operation.

| Request | JSON body | Success |
| --- | --- | --- |
| `POST /accounts` | Empty or `{}` | `201` with the new account and a zero balance |
| `GET /accounts/:id` | Empty | `200` with the account and current balance |
| `POST /accounts/:id/deposits` | `{"amountPaise": 500}` | `200` with the updated account |
| `POST /transfers` | `{"fromAccountId": "<uuid>", "toAccountId": "<uuid>", "amountPaise": 125}` | `200` with both updated accounts |

Each account has `id` and `balancePaise`. Amounts must be positive safe integers. Send bodies as `application/json`.

In a second terminal, run this from the project folder to create an account.

```sh
TOKEN=$(sed -n 's/^WALLET_API_TOKEN=//p' .env)
KEY=$(node -p "require('node:crypto').randomUUID()")
curl -i -X POST http://127.0.0.1:3000/accounts \
  -H "Authorization: Bearer $TOKEN" \
  -H "Idempotency-Key: $KEY"
```

Run it again to create a second account. Copy the two IDs, deposit 500 paise into the first account, then transfer 125 paise to the second. The balance endpoints should show 375 and 125 paise.

## Follow the code

1. [src/server.js](src/server.js) opens SQLite and starts Express with `app.listen()`.
2. [src/app.js](src/app.js) checks the token and request, then calls the wallet function for that route.
3. [src/wallet.js](src/wallet.js) reads or updates balances. The `transfer` function contains the debit and credit. `writeOnce` handles the SQLite transaction and retry record.

## Transfers, retries, and errors

- A transfer checks the source balance before updating either account. The debit, credit, and saved reply commit together. A database failure rolls them all back.
- Retrying the same request and key returns the original result with `Idempotency-Replayed: true`, including after a restart. A reused key with different inputs returns `409`. Use a fresh key if you want to try again after resolving an insufficient-funds refusal.
- `400` means invalid input, `401` means invalid or missing authentication, and `404` means an account or route was not found. `409` covers insufficient funds, an overflowing balance, or a key conflict. `413` and `415` cover oversized or unsupported request bodies. For `429` or `503`, wait for `Retry-After` and retry with the same key.
- Express applies a 120-request-per-minute limit per IP and caps JSON bodies at 4 KiB. Helmet adds security headers. Rate counters live in each server process, and SQLite keeps retry records for the life of the database.

## Test

```sh
npm test
```

The nine HTTP tests cover successful and refused transfers, concurrent spending, retry after reopening the database, rollback, lock contention, authentication, rate limiting, and amount limits.

## What I would change next

The service token can access every account. I would add account ownership checks before allowing multiple clients to use the API.
