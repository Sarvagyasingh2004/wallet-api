import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterEach, test } from 'node:test';
import { createApp } from '../src/app.js';
import { openWalletDatabase } from '../src/wallet.js';

const token = randomBytes(32).toString('hex');
const databases = new Set();
const temporaryDirectories = [];

function database(path = ':memory:') {
  const db = openWalletDatabase(path);
  databases.add(db);
  return db;
}

function closeDatabase(db) {
  db.close();
  databases.delete(db);
}

function filePath() {
  const directory = mkdtempSync(join(tmpdir(), 'wallet-test-'));
  temporaryDirectories.push(directory);
  return join(directory, 'wallet.sqlite');
}

afterEach(() => {
  for (const db of databases) closeDatabase(db);
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function client(db = database(), rateLimitMax = 120) {
  return request(createApp({ db, token, rateLimitMax }));
}

function post(api, url, key = randomUUID()) {
  return api.post(url).auth(token, { type: 'bearer' }).set('Idempotency-Key', key);
}

async function account(api, initialBalance = 0) {
  const created = await post(api, '/accounts').expect(201);
  const id = created.body.id;
  assert.equal(typeof id, 'string');
  assert.deepEqual(created.body, { id, balancePaise: 0 });
  assert.equal(created.headers.location, '/accounts/' + id);

  if (initialBalance > 0) {
    const deposited = await post(api, '/accounts/' + id + '/deposits')
      .send({ amountPaise: initialBalance })
      .expect(200);
    assert.deepEqual(deposited.body, { id, balancePaise: initialBalance });
  }
  return id;
}

async function balance(api, id) {
  const result = await api.get('/accounts/' + id).auth(token, { type: 'bearer' }).expect(200);
  return result.body.balancePaise;
}

test('transfers exact paise and returns both updated balances', async () => {
  const api = client();
  const from = await account(api, 1_000);
  const to = await account(api, 50);
  const result = await post(api, '/transfers')
    .send({ fromAccountId: from, toAccountId: to, amountPaise: 250 })
    .expect(200);

  assert.deepEqual(result.body, {
    from: { id: from, balancePaise: 750 },
    to: { id: to, balancePaise: 300 },
  });
  assert.equal(await balance(api, from), 750);
  assert.equal(await balance(api, to), 300);
});

test('refuses an overdraw and replays the refusal even after a deposit', async () => {
  const api = client();
  const from = await account(api, 100);
  const to = await account(api, 30);
  const key = randomUUID();
  const payload = { fromAccountId: from, toAccountId: to, amountPaise: 101 };
  const refused = await post(api, '/transfers', key).send(payload).expect(409);
  assert.equal(refused.body.error.code, 'INSUFFICIENT_FUNDS');
  assert.equal(await balance(api, from), 100);
  assert.equal(await balance(api, to), 30);

  await post(api, '/accounts/' + from + '/deposits').send({ amountPaise: 1 }).expect(200);
  await post(api, '/transfers', key).send(payload)
    .expect(409).expect('Idempotency-Replayed', 'true');
  assert.equal(await balance(api, from), 101);
  assert.equal(await balance(api, to), 30);
});

test('conserves paise when transfers compete for the same balance', async () => {
  const api = client();
  const from = await account(api, 100);
  const recipients = [await account(api), await account(api)];
  const results = await Promise.all(recipients.map((to) =>
    post(api, '/transfers').send({ fromAccountId: from, toAccountId: to, amountPaise: 80 })
  ));

  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  const balances = await Promise.all([from, ...recipients].map((id) => balance(api, id)));
  assert.equal(balances[0], 20);
  assert.deepEqual(balances.slice(1).sort((a, b) => a - b), [0, 80]);
  assert.equal(balances.reduce((total, value) => total + value, 0), 100);
});

test('applies concurrent retries once and replays the result after reopening the database', async () => {
  const path = filePath();
  const db = database(path);
  const api = client(db);
  const from = await account(api, 100);
  const to = await account(api);
  const key = randomUUID();
  const payload = { fromAccountId: from, toAccountId: to, amountPaise: 40 };

  const results = await Promise.all([
    post(api, '/transfers', key).send(payload).expect(200),
    post(api, '/transfers', key).send(payload).expect(200),
  ]);
  const replays = results.filter((result) => result.headers['idempotency-replayed'] === 'true');
  assert.equal(replays.length, 1);
  assert.deepEqual(results[0].body, results[1].body);
  closeDatabase(db);

  const reopenedApi = client(database(path));
  const replay = await post(reopenedApi, '/transfers', key)
    .send({ amountPaise: 40, toAccountId: to, fromAccountId: from })
    .expect(200).expect('Idempotency-Replayed', 'true');
  assert.deepEqual(replay.body, results[0].body);
  const conflict = await post(reopenedApi, '/transfers', key)
    .send({ ...payload, amountPaise: 41 }).expect(409);
  assert.equal(conflict.body.error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(await balance(reopenedApi, from), 60);
  assert.equal(await balance(reopenedApi, to), 40);
});

test('rolls back the debit when the credit fails and lets the same key retry', async (t) => {
  const db = database();
  const api = client(db);
  const from = await account(api, 100);
  const to = await account(api);
  const key = randomUUID();
  const payload = { fromAccountId: from, toAccountId: to, amountPaise: 40 };

  db.exec([
    'CREATE TEMP TRIGGER reject_credit BEFORE UPDATE ON accounts',
    'WHEN OLD.balance_paise = 0 AND NEW.balance_paise > 0 BEGIN',
    "SELECT RAISE(ABORT, 'test credit failure'); END;",
  ].join(' '));
  t.mock.method(console, 'error', () => {});
  await post(api, '/transfers', key).send(payload).expect(500);
  assert.equal(await balance(api, from), 100);
  assert.equal(await balance(api, to), 0);

  db.exec('DROP TRIGGER reject_credit');
  await post(api, '/transfers', key).send(payload).expect(200);
  assert.equal(await balance(api, from), 60);
  assert.equal(await balance(api, to), 40);
});

test('returns a retryable response while another connection holds the write lock', async () => {
  const path = filePath();
  const db = database(path);
  const writer = database(path);
  const api = client(db);
  const id = await account(api);
  const url = '/accounts/' + id + '/deposits';
  const key = randomUUID();

  writer.exec('BEGIN IMMEDIATE');
  try {
    await post(api, url, key).send({ amountPaise: 50 }).expect(503).expect('Retry-After', '1');
  } finally {
    writer.exec('ROLLBACK');
  }

  await post(api, url, key).send({ amountPaise: 50 }).expect(200);
  assert.equal(await balance(api, id), 50);
});

test('requires authentication and an idempotency key for writes', async () => {
  const api = client();
  await api.post('/accounts').expect(401).expect('WWW-Authenticate', 'Bearer');
  await api.post('/accounts').auth(randomBytes(32).toString('hex'), { type: 'bearer' }).expect(401);
  await api.post('/accounts').auth(token, { type: 'bearer' }).expect(400);
  await api.get('/accounts/unknown').expect(401);
});

test('rate-limits requests from the same client and advertises when to retry', async () => {
  const api = client(database(), 2);
  await api.get('/accounts/unknown').expect(401);
  await api.get('/accounts/unknown').expect(401);
  const limited = await post(api, '/accounts').expect(429).expect('Retry-After', /^[1-9]\d*$/);
  assert.equal(limited.body.error.code, 'RATE_LIMITED');
});

test('rejects fractional, unsafe, and overflowing amounts without changing balances', async () => {
  const api = client();
  const from = await account(api, 100);
  const to = await account(api, Number.MAX_SAFE_INTEGER);
  const deposit = '/accounts/' + from + '/deposits';
  for (const amountPaise of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '100']) {
    await post(api, deposit).send({ amountPaise }).expect(400);
  }
  const selfTransfer = await post(api, '/transfers')
    .send({ fromAccountId: from, toAccountId: from, amountPaise: 1 }).expect(400);
  assert.equal(selfTransfer.body.error.code, 'SAME_ACCOUNT');
  const refused = await post(api, '/transfers')
    .send({ fromAccountId: from, toAccountId: to, amountPaise: 1 }).expect(409);
  assert.equal(refused.body.error.code, 'BALANCE_LIMIT');
  assert.equal(await balance(api, from), 100);
  assert.equal(await balance(api, to), Number.MAX_SAFE_INTEGER);
});
