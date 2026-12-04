import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import request from 'supertest';
import { afterEach, expect, test, vi } from 'vitest';
import { createApp } from '../src/app.ts';
import { openWalletDatabase } from '../src/wallet.ts';

const token = randomBytes(32).toString('hex');
const databases = new Set<DatabaseSync>();
const temporaryDirectories: string[] = [];

function database(path = ':memory:') {
  const db = openWalletDatabase(path);
  databases.add(db);
  return db;
}

function closeDatabase(db: DatabaseSync) {
  db.close();
  databases.delete(db);
}

function filePath() {
  const directory = mkdtempSync(join(tmpdir(), 'wallet-test-'));
  temporaryDirectories.push(directory);
  return join(directory, 'wallet.sqlite');
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases) closeDatabase(db);
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function client(db = database(), rateLimitMax = 120) {
  return request(createApp({ db, token, rateLimitMax }));
}

type Client = ReturnType<typeof client>;

function post(api: Client, url: string, key = randomUUID()) {
  return api.post(url).auth(token, { type: 'bearer' }).set('Idempotency-Key', key);
}

async function account(api: Client, initialBalance = 0): Promise<string> {
  const created = await post(api, '/accounts').expect(201);
  const id: string = created.body.id;
  expect(created.body).toEqual({ id: expect.any(String), balancePaise: 0 });
  expect(created.headers.location).toBe('/accounts/' + id);

  if (initialBalance > 0) {
    const deposited = await post(api, '/accounts/' + id + '/deposits')
      .send({ amountPaise: initialBalance })
      .expect(200);
    expect(deposited.body).toEqual({ id, balancePaise: initialBalance });
  }
  return id;
}

async function balance(api: Client, id: string): Promise<number> {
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

  expect(result.body).toEqual({
    from: { id: from, balancePaise: 750 },
    to: { id: to, balancePaise: 300 },
  });
  expect(await balance(api, from)).toBe(750);
  expect(await balance(api, to)).toBe(300);
});

test('refuses an overdraw and replays the refusal even after a deposit', async () => {
  const api = client();
  const from = await account(api, 100);
  const to = await account(api, 30);
  const key = randomUUID();
  const payload = { fromAccountId: from, toAccountId: to, amountPaise: 101 };
  const refused = await post(api, '/transfers', key).send(payload).expect(409);
  expect(refused.body.error.code).toBe('INSUFFICIENT_FUNDS');
  expect(await balance(api, from)).toBe(100);
  expect(await balance(api, to)).toBe(30);

  await post(api, '/accounts/' + from + '/deposits').send({ amountPaise: 1 }).expect(200);
  await post(api, '/transfers', key).send(payload)
    .expect(409).expect('Idempotency-Replayed', 'true');
  expect(await balance(api, from)).toBe(101);
  expect(await balance(api, to)).toBe(30);
});

test('conserves paise when transfers compete for the same balance', async () => {
  const api = client();
  const from = await account(api, 100);
  const recipients = [await account(api), await account(api)];
  const results = await Promise.all(recipients.map((to) =>
    post(api, '/transfers').send({ fromAccountId: from, toAccountId: to, amountPaise: 80 })
  ));

  expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
  const balances = await Promise.all([from, ...recipients].map((id) => balance(api, id)));
  expect(balances[0]).toBe(20);
  expect(balances.slice(1).sort((a, b) => a - b)).toEqual([0, 80]);
  expect(balances.reduce((total, value) => total + value, 0)).toBe(100);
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
  expect(results.map((result) => result.headers['idempotency-replayed'])
    .filter((value) => value === 'true')).toHaveLength(1);
  expect(results[0].body).toEqual(results[1].body);
  closeDatabase(db);

  const reopenedApi = client(database(path));
  const replay = await post(reopenedApi, '/transfers', key)
    .send({ amountPaise: 40, toAccountId: to, fromAccountId: from })
    .expect(200).expect('Idempotency-Replayed', 'true');
  expect(replay.body).toEqual(results[0].body);
  const conflict = await post(reopenedApi, '/transfers', key)
    .send({ ...payload, amountPaise: 41 }).expect(409);
  expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  expect(await balance(reopenedApi, from)).toBe(60);
  expect(await balance(reopenedApi, to)).toBe(40);
});

test('rolls back the debit when the credit fails and lets the same key retry', async () => {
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
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await post(api, '/transfers', key).send(payload).expect(500);
  expect(await balance(api, from)).toBe(100);
  expect(await balance(api, to)).toBe(0);

  db.exec('DROP TRIGGER reject_credit');
  await post(api, '/transfers', key).send(payload).expect(200);
  expect(await balance(api, from)).toBe(60);
  expect(await balance(api, to)).toBe(40);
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
  expect(await balance(api, id)).toBe(50);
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
  expect(limited.body.error.code).toBe('RATE_LIMITED');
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
  expect(selfTransfer.body.error.code).toBe('SAME_ACCOUNT');
  const refused = await post(api, '/transfers')
    .send({ fromAccountId: from, toAccountId: to, amountPaise: 1 }).expect(409);
  expect(refused.body.error.code).toBe('BALANCE_LIMIT');
  expect(await balance(api, from)).toBe(100);
  expect(await balance(api, to)).toBe(Number.MAX_SAFE_INTEGER);
});
