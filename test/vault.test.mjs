import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { createVaultNavigation } from '../src/vault-navigation.mjs';
import { createVault } from '../src/vault.mjs';

test('Markdown vault is profile-scoped, path-contained, and uses optimistic writes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tamanitomo-vault-'));
  const store = new Store(':memory:');
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const q = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Gentle' }).id;
    const vault = createVault(directory, store);
    const address = 'Journal/Garden.md';
    const initial = await vault.write(p, address, { version: null, content: 'Mint' });
    assert.deepEqual(await vault.list(p), [address]);
    assert.deepEqual(await vault.list(q), []);
    await assert.rejects(() => vault.read(q, address), /not found/);
    await assert.rejects(() => vault.read(p, '../Garden.md'), /ordinary/);
    await assert.rejects(() => vault.write(p, address, { version: null, content: 'Collision' }), /changed/);
    const [a, b] = await Promise.allSettled([
      vault.write(p, address, { version: initial.version, content: 'Rosemary' }),
      vault.write(p, address, { version: initial.version, content: 'Basil' }),
    ]);
    assert.equal(a.status, 'fulfilled');
    assert.equal(b.status, 'rejected');
    assert.equal((await vault.read(p, address)).content, 'Rosemary');
    if (process.platform !== 'win32') {
      const outside = join(directory, 'outside.txt');
      await writeFile(outside, 'private');
      await symlink(outside, join(directory, 'vault', p, 'Linked.md'));
      await assert.rejects(() => vault.read(p, 'Linked.md'), /Invalid vault note/);
      assert.deepEqual(await vault.list(p), [address]);
    }
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('vault snapshot stores Markdown changes in a local repository and skips an unchanged vault', async () => {
  const { execFileSync } = await import('node:child_process');
  const { vaultSnapshot } = await import('../src/vault-history.mjs');
  const directory = await mkdtemp(join(tmpdir(), 'tamanitomo-vault-history-'));
  const store = new Store(':memory:');
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const vault = createVault(directory, store);
    const run = vaultSnapshot(vault);
    await vault.write(profile, 'Day.md', { version: null, content: 'The first day.' });
    await writeFile(join(await vault.root(profile), '.env'), 'a local secret');
    const snapshot = await run({ profile });
    assert.equal(snapshot.state, 'completed', snapshot.detail);
    assert.equal((await run({ profile })).state, 'skipped');
    const files = execFileSync('git', ['ls-tree', '--name-only', 'HEAD'], { cwd: await vault.root(profile), encoding: 'utf8' });
    assert.equal(files.trim(), 'Day.md');
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('vault navigation searches filenames and text and separates confirmed links from ambiguous names', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tamanitomo-vault-links-'));
  const store = new Store(':memory:');
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const q = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Gentle' }).id;
    const vault = createVault(directory, store);
    const nav = createVaultNavigation(vault);
    const write = (profile, path, content) => vault.write(profile, path, { version: null, content });
    await write(p, 'A/Garden.md', '---\naliases: [Basil patch]\n---\n# My herbs\nA spot for háRSfa.');
    await write(p, 'B/Garden.md', '# Second plot');
    await write(p, 'B/Daily.md', '[[A/Garden#My herbs|herbs]] then [relative](../A/Garden.md#my-herbs)');
    await write(p, 'A/Ambiguous.md', '[[Garden]] and https://example.invalid');
    await write(p, 'A/Embed.md', '![[Basil patch]]');
    await write(p, 'A/Mentions.md', 'We visited the basil patch.');
    await write(p, 'A/Code.md', '\x60\x60\x60md\n[[A/Garden]]\n\x60\x60\x60\n\x60[[Basil patch]]\x60');
    await write(q, 'Foreign.md', 'hársfa [[A/Garden]]');
    const result = await nav.search(p, 'HÁRSFA');
    assert.equal(result.limited, false);
    assert.deepEqual(result.matches.map(row => row.path), ['A/Garden.md']);
    assert.deepEqual((await nav.search(p, 'Daily.md')).matches.map(row => row.path), ['B/Daily.md']);
    const backlinks = await nav.backlinks(p, 'A/Garden.md');
    assert.deepEqual(backlinks.linked.map(row => [row.path, row.label, row.embed]), [
      ['A/Embed.md', 'Basil patch', true], ['B/Daily.md', 'herbs', false], ['B/Daily.md', 'relative', false],
    ]);
    assert.deepEqual(backlinks.ambiguous[0].candidates, ['A/Garden.md', 'B/Garden.md']);
    assert.deepEqual(backlinks.unlinked.map(row => row.path), ['A/Mentions.md']);
    assert.deepEqual((await nav.resolve(p, { source: 'B/Daily.md', target: 'Basil patch', kind: 'wiki' })).candidates, ['A/Garden.md']);
    assert.deepEqual((await nav.resolve(p, { source: 'B/Daily.md', target: '../../A/Garden.md', kind: 'md' })).candidates, []);
    assert.deepEqual((await nav.resolve(p, { source: 'B/Daily.md', target: 'https://example.invalid/A/Garden.md', kind: 'md' })).candidates, []);
    await assert.rejects(nav.backlinks(q, 'A/Garden.md'), /not found/);
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});
