import { readFile, readdir } from 'node:fs/promises';
import { strict as assert } from 'node:assert';

const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));
const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
assert.deepEqual(Object.keys(manifest.dependencies).sort(), ['@earendil-works/pi-coding-agent', 'cron-parser', 'yaml']);
assert.deepEqual(manifest.files, ['src', 'LICENSE', 'README.md', 'THIRD-PARTY-NOTICES.md']);
assert.ok(Object.keys(lock.packages).every(path => !/(hermes-agent|deepseek-ai\/dsh)/i.test(path)));
const src = new URL('../src/', import.meta.url);
for (const path of await readdir(src, { recursive: true })) {
  if (!path.endsWith('.mjs') && !path.endsWith('.js')) continue;
  const code = await readFile(new URL(path, src), 'utf8');
  // Existing gateway clients use this exact public discriminator.
  const wireLiterals = {
    'compatibility-runs.mjs': /object: 'hermes\.run(?:\.steer|\.approval_response)?'/gu,
    'openai-ingress.mjs': "'x-hermes-session-key'",
  };
  const wireLiteral = wireLiterals[path];
  const source = wireLiteral ? code.replace(wireLiteral, '') : code;
  assert.doesNotMatch(source, /hermes|deepseek-ai\/dsh/i);
}
console.log('Production dependency lock, release file list, and service code use Pi only.');
