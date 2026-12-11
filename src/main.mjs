import { mkdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { resolve, join } from 'node:path';
import { Store } from './store.mjs';
import { createPiRuntime } from './pi-runtime.mjs';
import { createService } from './service.mjs';

const directory = resolve(process.env.TAMANITOMO_DATA || 'data');
await mkdir(directory, { recursive: true, mode: 0o700 });
const token = process.env.TAMANITOMO_TOKEN || randomBytes(32).toString('base64url');
const port = Number(process.env.TAMANITOMO_PORT || 8770);
const model = process.env.TAMANITOMO_MODEL;
if (!model) throw new Error('Set TAMANITOMO_MODEL before starting.');
const store = new Store(join(directory, 'companion.sqlite'));
const runtime = await createPiRuntime({
  directory, store, model,
  provider: process.env.TAMANITOMO_PROVIDER || 'openai',
  baseUrl: process.env.TAMANITOMO_BASE_URL,
  apiKey: process.env.TAMANITOMO_API_KEY,
});
const service = createService({ store, runtime, token });
await new Promise((done, reject) => {
  service.server.once('error', reject);
  service.server.listen(port, '127.0.0.1', done);
});
console.log('Tamanitomo is running at http://127.0.0.1:' + service.server.address().port);
if (!process.env.TAMANITOMO_TOKEN) console.log('Access token for this run:', token);
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  try { await service.stop(); }
  finally { store.close(); }
}
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
