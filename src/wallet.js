import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export function failure(status, code, message) {
  return { status, body: { error: { code, message } } };
}

const invalidAmount = failure(400, 'INVALID_AMOUNT', 'amountPaise must be a positive safe integer.');
const missingAccount = failure(404, 'ACCOUNT_NOT_FOUND', 'Account not found.');
const balanceLimit = failure(409, 'BALANCE_LIMIT', 'The resulting balance is too large.');

function validAmount(amount) {
  return Number.isSafeInteger(amount) && amount > 0;
}

export function openWalletDatabase(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout = 250;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;

      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        balance_paise INTEGER NOT NULL CHECK (balance_paise BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER})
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

export function isDatabaseBusy(error) {
  // Extended SQLite errors keep the primary code in the low byte.
  const code = error?.errcode % 256;
  return code === 5 || code === 6; // SQLITE_BUSY or SQLITE_LOCKED
}

export function createWallet(db) {
  const insertAccount = db.prepare('INSERT INTO accounts (id, balance_paise) VALUES (?, 0)');
  const findAccount = db.prepare('SELECT id, balance_paise AS balancePaise FROM accounts WHERE id = ?');
  const updateBalance = db.prepare('UPDATE accounts SET balance_paise = ? WHERE id = ?');
  const findSavedReply = db.prepare('SELECT request_hash, response_json FROM idempotency_keys WHERE key = ?');
  const saveReply = db.prepare('INSERT INTO idempotency_keys (key, request_hash, response_json) VALUES (?, ?, ?)');

  function getAccount(id) {
    return findAccount.get(id);
  }

  function writeOnce(key, request, changeBalances) {
    const requestHash = createHash('sha256').update(JSON.stringify(request)).digest('hex');

    // Lock before reading balances. The balance changes and saved reply commit together.
    db.exec('BEGIN IMMEDIATE');
    try {
      const saved = findSavedReply.get(key);
      let result;
      if (!saved) {
        result = changeBalances();
        saveReply.run(key, requestHash, JSON.stringify(result));
      } else if (saved.request_hash === requestHash) {
        result = JSON.parse(saved.response_json);
        result.replayed = true;
      } else {
        result = failure(409, 'IDEMPOTENCY_CONFLICT', 'This key belongs to a different request.');
      }
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  function createAccount(key) {
    return writeOnce(key, ['createAccount'], () => {
      const id = randomUUID();
      insertAccount.run(id);
      return { status: 201, body: { id, balancePaise: 0 } };
    });
  }

  function deposit(key, id, amount) {
    if (!validAmount(amount)) return invalidAmount;

    return writeOnce(key, ['deposit', id, amount], () => {
      const account = getAccount(id);
      if (!account) return missingAccount;

      const balancePaise = account.balancePaise + amount;
      if (!Number.isSafeInteger(balancePaise)) return balanceLimit;

      updateBalance.run(balancePaise, id);
      return { status: 200, body: { id, balancePaise } };
    });
  }

  function transfer(key, fromId, toId, amount) {
    if (!validAmount(amount)) return invalidAmount;
    if (fromId === toId) {
      return failure(400, 'SAME_ACCOUNT', 'Source and destination must be different accounts.');
    }

    return writeOnce(key, ['transfer', fromId, toId, amount], () => {
      const from = getAccount(fromId);
      const to = getAccount(toId);
      if (!from || !to) return missingAccount;

      const fromBalance = from.balancePaise - amount;
      const toBalance = to.balancePaise + amount;
      if (fromBalance < 0) {
        return failure(409, 'INSUFFICIENT_FUNDS', 'The source account has insufficient funds.');
      }
      if (!Number.isSafeInteger(toBalance)) return balanceLimit;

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
  }

  return { createAccount, getAccount, deposit, transfer };
}
