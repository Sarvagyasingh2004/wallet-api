import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { createWallet, failure, isDatabaseBusy } from './wallet.js';

const invalidBody = failure(400, 'INVALID_BODY', 'Expected a JSON object with the documented fields.');
const invalidId = failure(400, 'INVALID_ACCOUNT_ID', 'Account IDs must be UUIDs.');
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function createApp({ db, token, rateLimitMax = 120 }) {
  if (!/^[0-9a-f]{64}$/i.test(token)) {
    throw new Error('WALLET_API_TOKEN must be a 64-character hexadecimal secret.');
  }

  const expectedToken = Buffer.from(token);
  const wallet = createWallet(db);
  const app = express();

  app.disable('x-powered-by');
  app.use(helmet());
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(rateLimit({
    windowMs: 60_000,
    limit: rateLimitMax,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: failure(429, 'RATE_LIMITED', 'The request limit was reached. Retry after the indicated delay.').body,
  }));
  app.use((req, res, next) => {
    const match = /^Bearer +([0-9a-f]{64})$/i.exec(req.get('Authorization') ?? '');
    if (!match || !timingSafeEqual(Buffer.from(match[1]), expectedToken)) {
      res.set('WWW-Authenticate', 'Bearer');
      return reply(res, failure(401, 'UNAUTHORIZED', 'A valid bearer token is required.'));
    }
    next();
  });
  app.use((req, res, next) => {
    if (req.method === 'POST' && req.get('Content-Length') !== '0'
      && req.is('application/json') === false) {
      return reply(res, failure(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the request as application/json.'));
    }
    next();
  });
  app.use(express.json({ limit: '4kb', inflate: false }));

  app.post('/accounts', requireKey, (req, res) => {
    if (req.body !== undefined && !hasFields(req.body)) return reply(res, invalidBody);
    return reply(res, wallet.createAccount(res.locals.key));
  });

  app.get('/accounts/:id', (req, res) => {
    const id = accountId(req.params.id);
    if (!id) return reply(res, invalidId);

    const account = wallet.getAccount(id);
    if (!account) return reply(res, failure(404, 'ACCOUNT_NOT_FOUND', 'Account not found.'));
    return res.json(account);
  });

  app.post('/accounts/:id/deposits', requireKey, (req, res) => {
    const id = accountId(req.params.id);
    if (!id) return reply(res, invalidId);
    if (!hasFields(req.body, 'amountPaise')) return reply(res, invalidBody);
    return reply(res, wallet.deposit(res.locals.key, id, req.body.amountPaise));
  });

  app.post('/transfers', requireKey, (req, res) => {
    if (!hasFields(req.body, 'fromAccountId', 'toAccountId', 'amountPaise')) {
      return reply(res, invalidBody);
    }
    const fromId = accountId(req.body.fromAccountId);
    const toId = accountId(req.body.toAccountId);
    if (!fromId || !toId) return reply(res, invalidId);
    return reply(res, wallet.transfer(res.locals.key, fromId, toId, req.body.amountPaise));
  });

  app.use((req, res) => reply(res, failure(404, 'ROUTE_NOT_FOUND', 'Route not found.')));
  app.use(handleError);
  return app;
}

function accountId(value) {
  if (typeof value === 'string' && uuid.test(value)) return value.toLowerCase();
}

function hasFields(body, ...fields) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return false;
  return Object.keys(body).length === fields.length
    && fields.every((field) => Object.hasOwn(body, field));
}

function requireKey(req, res, next) {
  const key = req.get('Idempotency-Key');
  if (!key || !/^[A-Za-z0-9._~-]{1,128}$/.test(key)) {
    return reply(res, failure(400, 'INVALID_IDEMPOTENCY_KEY', 'Provide a valid Idempotency-Key header.'));
  }
  res.locals.key = key;
  next();
}

function reply(res, result) {
  if (result.status === 201) res.location('/accounts/' + result.body.id);
  if (result.replayed) res.set('Idempotency-Replayed', 'true');
  return res.status(result.status).json(result.body);
}

const parserErrors = {
  400: failure(400, 'INVALID_REQUEST', 'The request could not be parsed.'),
  413: failure(413, 'BODY_TOO_LARGE', 'The JSON body is limited to 4 KiB.'),
  415: failure(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send uncompressed UTF-8 JSON.'),
};

function handleError(error, req, res, next) {
  if (res.headersSent) return next(error);
  if (isDatabaseBusy(error)) {
    res.set('Retry-After', '1');
    return reply(res, failure(503, 'DATABASE_BUSY', 'Retry the request with the same idempotency key.'));
  }
  if (Object.hasOwn(parserErrors, error?.status)) return reply(res, parserErrors[error.status]);

  console.error('Unexpected wallet API error', error);
  return reply(res, failure(500, 'INTERNAL_ERROR', 'An unexpected error occurred.'));
}
