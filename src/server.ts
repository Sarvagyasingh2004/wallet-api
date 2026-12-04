import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { createApp } from './app.ts';
import { openWalletDatabase } from './wallet.ts';

const port = Number(process.env.PORT ?? '3000');
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error('PORT must be an integer between 1 and 65535.');
}

const path = process.env.WALLET_DB_PATH ?? './data/wallet.sqlite';
process.umask(0o077);
if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });

const db = openWalletDatabase(path);
const app = createApp({ db, token: process.env.WALLET_API_TOKEN ?? '' });
const server = createServer({
  headersTimeout: 10_000,
  requestTimeout: 15_000,
  connectionsCheckingInterval: 5_000,
  maxHeaderSize: 8 * 1024,
}, app);

server.once('error', (error) => {
  console.error('Could not start the wallet API', error.message);
  db.close();
  process.exitCode = 1;
});
server.listen(port, '127.0.0.1', () => {
  console.log('Wallet API listening at http://127.0.0.1:' + port);
});

function stop() {
  if (server.listening) server.close(() => db.close());
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
