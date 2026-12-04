import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createApp } from './app.js';
import { openWalletDatabase } from './wallet.js';

const port = Number(process.env.PORT ?? '3000');
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error('PORT must be an integer between 1 and 65535.');
}

const path = process.env.WALLET_DB_PATH ?? './data/wallet.sqlite';
process.umask(0o077);
if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });

const db = openWalletDatabase(path);
const app = createApp({ db, token: process.env.WALLET_API_TOKEN ?? '' });
const server = app.listen(port, '127.0.0.1');
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.setTimeout(15_000);

server.once('listening', () => console.log('Wallet API listening at http://127.0.0.1:' + port));
server.once('error', (error) => {
  console.error('Could not start the wallet API', error.message);
  db.close();
  process.exitCode = 1;
});

function stop() {
  if (server.listening) server.close(() => db.close());
}
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
