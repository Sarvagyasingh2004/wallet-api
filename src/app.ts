import { timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import express from 'express';
import type { ErrorRequestHandler, Request, Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { createWallet, errorBody, isDatabaseBusy } from './wallet.ts';
import type { WalletResponse } from './wallet.ts';

type AppOptions = { db: DatabaseSync; token: string; rateLimitMax?: number };

class RequestError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function objectWithFields(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== fields.length || !fields.every((field) => Object.hasOwn(value, field))) {
    throw new RequestError(400, 'INVALID_BODY', 'Expected a JSON object with the documented fields.');
  }
  return value as Record<string, unknown>;
}

function parseAccountId(value: unknown): string {
  if (typeof value !== 'string'
    || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) {
    throw new RequestError(400, 'INVALID_ACCOUNT_ID', 'Account IDs must be UUIDs.');
  }
  return value.toLowerCase();
}

function idempotencyKey(request: Request): string {
  const key = request.get('Idempotency-Key');
  if (!key || !/^[A-Za-z0-9._~-]{1,128}$/.test(key)) {
    throw new RequestError(400, 'INVALID_IDEMPOTENCY_KEY', 'Provide a valid Idempotency-Key header.');
  }
  return key;
}

function sendMutation(response: Response, result: WalletResponse) {
  if (result.status === 201) response.location('/accounts/' + result.body.id);
  if (result.replayed) response.set('Idempotency-Replayed', 'true');
  response.status(result.status).json(result.body);
}

const handleError: ErrorRequestHandler = (error: unknown, _request, response, next) => {
  if (response.headersSent) {
    next(error);
    return;
  }
  if (error instanceof RequestError) {
    response.status(error.status).json(errorBody(error.code, error.message));
    return;
  }
  if (isDatabaseBusy(error)) {
    response.set('Retry-After', '1').status(503)
      .json(errorBody('DATABASE_BUSY', 'Retry the request with the same idempotency key.'));
    return;
  }

  const status = error instanceof Error && 'status' in error ? error.status : undefined;
  if (status === 400) {
    response.status(400).json(errorBody('INVALID_REQUEST', 'The request could not be parsed.'));
    return;
  }
  if (status === 413) {
    response.status(413).json(errorBody('BODY_TOO_LARGE', 'The JSON body is limited to 4 KiB.'));
    return;
  }
  if (status === 415) {
    response.status(415).json(errorBody('UNSUPPORTED_MEDIA_TYPE', 'Send uncompressed UTF-8 JSON.'));
    return;
  }

  console.error('Unexpected wallet API error', error);
  response.status(500).json(errorBody('INTERNAL_ERROR', 'An unexpected error occurred.'));
};

export function createApp({ db, token, rateLimitMax = 120 }: AppOptions) {
  if (!/^[0-9a-f]{64}$/i.test(token)) {
    throw new Error('WALLET_API_TOKEN must be a 64-character hexadecimal secret.');
  }
  const expectedToken = Buffer.from(token);
  const app = express();
  const wallet = createWallet(db);

  app.disable('x-powered-by');
  app.use(helmet());
  app.use((_request, response, next) => {
    response.set('Cache-Control', 'no-store');
    next();
  });
  app.use(rateLimit({
    windowMs: 60_000,
    limit: rateLimitMax,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: errorBody('RATE_LIMITED', 'The request limit was reached. Retry after the indicated delay.'),
  }));
  app.use((request, response, next) => {
    const supplied = /^Bearer +([0-9a-f]{64})$/i.exec(request.get('Authorization') ?? '');
    if (!supplied || !timingSafeEqual(Buffer.from(supplied[1]), expectedToken)) {
      response.set('WWW-Authenticate', 'Bearer').status(401)
        .json(errorBody('UNAUTHORIZED', 'A valid bearer token is required.'));
      return;
    }
    next();
  });
  app.use((request, _response, next) => {
    if (request.method === 'POST' && request.get('Content-Length') !== '0'
      && request.is('application/json') === false) {
      throw new RequestError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the request as application/json.');
    }
    next();
  });
  app.use(express.json({ limit: '4kb', inflate: false }));

  app.post('/accounts', (request, response) => {
    const key = idempotencyKey(request);
    if (request.body !== undefined) objectWithFields(request.body, []);
    sendMutation(response, wallet.createAccount(key));
  });

  app.get('/accounts/:id', (request, response) => {
    const account = wallet.getAccount(parseAccountId(request.params.id));
    if (!account) {
      response.status(404).json(errorBody('ACCOUNT_NOT_FOUND', 'Account not found.'));
      return;
    }
    response.json(account);
  });

  app.post('/accounts/:id/deposits', (request, response) => {
    const key = idempotencyKey(request);
    const id = parseAccountId(request.params.id);
    const { amountPaise } = objectWithFields(request.body, ['amountPaise']);
    sendMutation(response, wallet.deposit(key, id, amountPaise));
  });

  app.post('/transfers', (request, response) => {
    const key = idempotencyKey(request);
    const body = objectWithFields(request.body, ['fromAccountId', 'toAccountId', 'amountPaise']);
    const fromId = parseAccountId(body.fromAccountId);
    const toId = parseAccountId(body.toAccountId);
    sendMutation(response, wallet.transfer(key, fromId, toId, body.amountPaise));
  });

  app.use((_request, response) => {
    response.status(404).json(errorBody('ROUTE_NOT_FOUND', 'Route not found.'));
  });
  app.use(handleError);

  return app;
}
