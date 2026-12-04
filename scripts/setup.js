import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const token = randomBytes(32).toString('hex');
try {
  writeFileSync('.env', 'WALLET_API_TOKEN=' + token + '\n', { flag: 'wx', mode: 0o600 });
  console.log('Created .env with a local wallet API token.');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log('Using the existing .env file.');
}
