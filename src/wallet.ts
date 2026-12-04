import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const MAX_BALANCE = Number.MAX_SAFE_INTEGER;

type Account = { id: string; balancePaise: number };
type Transfer = { from: Account; to: Account };
type ErrorBody = { error: { code: string; message: string } };
type MutationResult =
  | { status: 200; body: Account | Transfer }
  | { status: 201; body: Account }
  | { status: 404 | 409; body: ErrorBody };

export type WalletResponse =
  | (MutationResult & { replayed?: true })
  | { status: 400; body: ErrorBody; replayed?: never };

export function errorBody(code: string, message: string): ErrorBody {
  return { error: { code, message } };
}

export function openWalletDatabase(path: string) {
  const db = new DatabaseSync(path);

  try {
    db.exec(`
      PRAGMA busy_timeout = 250;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;

      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        balance_paise INTEGER NOT NULL CHECK (balance_paise BETWEEN 0 AND ${MAX_BALANCE})
      ) STRICT;

      CREATE TABLE IF NOT EXISTS idempotency_keys (
        key TEXT PRIMARY KEY,
        request_hash TEXT NOT NULL,
        response_json TEXT NOT NULL
      ) STRICT;
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function isDatabaseBusy(error: unknown): boolean {
  if (!(error instanceof Error) || !('errcode' in error) || typeof error.errcode !== 'number') {
    return false;
  }
  // SQLite extended result codes keep the primary result in the low byte.
  const primaryCode = error.errcode & 0xff;
  return primaryCode === 5 || primaryCode === 6;
}

function isValidAmount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function invalidAmount(): WalletResponse {
  return {
    status: 400,
    body: errorBody('INVALID_AMOUNT', 'amountPaise must be a positive safe integer.'),
  };
}

function accountNotFound(): MutationResult {
  return { status: 404, body: errorBody('ACCOUNT_NOT_FOUND', 'Account not found.') };
}

function balanceLimit(): MutationResult {
  return { status: 409, body: errorBody('BALANCE_LIMIT', 'The resulting balance is too large.') };
}

export function createWallet(db: DatabaseSync) {
  const insertAccount = db.prepare('INSERT INTO accounts (id, balance_paise) VALUES (?, 0)');
  const selectBalance = db.prepare('SELECT balance_paise FROM accounts WHERE id = ?');
  const updateBalance = db.prepare('UPDATE accounts SET balance_paise = ? WHERE id = ?');
  const selectReplay = db.prepare(
    'SELECT request_hash, response_json FROM idempotency_keys WHERE key = ?',
  );
  const insertReplay = db.prepare(
    'INSERT INTO idempotency_keys (key, request_hash, response_json) VALUES (?, ?, ?)',
  );

  function getAccount(id: string): Account | undefined {
    const row = selectBalance.get(id);
    return row ? { id, balancePaise: Number(row.balance_paise) } : undefined;
  }

  function mutate(
    key: string,
    request: ReadonlyArray<string | number>,
    apply: () => MutationResult,
  ): WalletResponse {
    const fingerprint = createHash('sha256').update(JSON.stringify(request)).digest('hex');

    // Reserve the write lock before reading balances or looking up the key.
    db.exec('BEGIN IMMEDIATE');
    try {
      const prior = selectReplay.get(key);
      let result: WalletResponse;

      if (!prior) {
        result = apply();
        insertReplay.run(key, fingerprint, JSON.stringify(result));
      } else if (prior.request_hash === fingerprint) {
        const saved = JSON.parse(String(prior.response_json)) as MutationResult;
        result = { ...saved, replayed: true };
      } else {
        result = {
          status: 409,
          body: errorBody('IDEMPOTENCY_CONFLICT', 'This key belongs to a different request.'),
        };
      }

      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    getAccount,
    createAccount(key: string): WalletResponse {
      return mutate(key, ['createAccount'], () => {
        const id = randomUUID();
        insertAccount.run(id);
        return { status: 201, body: { id, balancePaise: 0 } };
      });
    },
    deposit(key: string, id: string, amountPaise: unknown): WalletResponse {
      if (!isValidAmount(amountPaise)) return invalidAmount();

      return mutate(key, ['deposit', id, amountPaise], () => {
        const account = getAccount(id);
        if (!account) return accountNotFound();

        const balancePaise = account.balancePaise + amountPaise;
        if (!Number.isSafeInteger(balancePaise)) return balanceLimit();

        updateBalance.run(balancePaise, id);
        return { status: 200, body: { id, balancePaise } };
      });
    },
    transfer(key: string, fromId: string, toId: string, amountPaise: unknown): WalletResponse {
      if (!isValidAmount(amountPaise)) return invalidAmount();
      if (fromId === toId) {
        return {
          status: 400,
          body: errorBody('SAME_ACCOUNT', 'Source and destination must be different accounts.'),
        };
      }

      return mutate(key, ['transfer', fromId, toId, amountPaise], () => {
        const from = getAccount(fromId);
        const to = getAccount(toId);
        if (!from || !to) return accountNotFound();

        const fromBalance = from.balancePaise - amountPaise;
        if (fromBalance < 0) {
          return {
            status: 409,
            body: errorBody('INSUFFICIENT_FUNDS', 'The source account has insufficient funds.'),
          };
        }

        const toBalance = to.balancePaise + amountPaise;
        if (!Number.isSafeInteger(toBalance)) return balanceLimit();

        updateBalance.run(fromBalance, fromId);
        updateBalance.run(toBalance, toId);
        return {
          status: 200,
          body: {
            from: { id: fromId, balancePaise: fromBalance },
            to: { id: toId, balancePaise: toBalance },
          },
        };
      });
    },
  };
}
