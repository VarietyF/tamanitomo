import { readFile } from 'node:fs/promises';
import { strict as assert } from 'node:assert';

const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
assert.deepEqual(Object.keys(manifest.dependencies).sort(), ['@earendil-works/pi-coding-agent', 'cron-parser']);
assert.ok(Object.keys(lock.packages).every(path => !/(hermes-agent|deepseek-ai\/dsh)/i.test(path)));
for (const path of ['main.mjs', 'service.mjs', 'pi-runtime.mjs', 'store.mjs', 'context.mjs', 'scheduler.mjs', 'maintenance.mjs', 'outbox.mjs', 'telegram.mjs', 'model-routes.mjs', 'recovery.mjs', 'cli.mjs']) {
  assert.doesNotMatch(await readFile(new URL('../src/' + path, import.meta.url), 'utf8'), /hermes|deepseek-ai\/dsh/i);
}
console.log('Production dependency lock and service entry points use Pi only.');
