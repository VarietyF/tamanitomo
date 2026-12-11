import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import { Store } from '../src/store.mjs';
import { createService } from '../src/service.mjs';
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

test('moving a note rewrites resolved links and can finish an interrupted move without granting access', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tamanitomo-vault-move-'));
  const store = new Store(':memory:');
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const vault = createVault(directory, store);
    const nav = createVaultNavigation(vault);
    const create = (path, content) => vault.write(profile, path, { version: null, content });
    const from = 'Beds/Garden.md';
    const dest = 'Notes/Herb Plot.md';
    const before = await create(from, '---\naliases: [Basil patch]\n---\n[soil](Soil.md#earth "read more")\n');
    await create('Beds/Soil.md', '# Earth');
    await create('Other/Garden.md', 'Another garden.');
    const backlink = 'Journal.md';
    const incoming = '[[Beds/Garden#plan|beds]] [[Basil patch]] [[Garden]] [direct](<Beds/Garden.md#plan> "keep")';
    const incomingVersion = await create(backlink, incoming + '\r\n\x60[[Beds/Garden]]\x60\r\n');
    await vault.share(profile, from, { enabled: true, version: before.version });
    await vault.share(profile, backlink, { enabled: true, version: incomingVersion.version });
    const input = { path: from, dest, key: 'relocate', version: before.version };
    const moved = await nav.move(profile, input);
    assert.deepEqual(moved, { path: dest, rewritten: 3, ambiguous: 1 });
    assert.deepEqual(await nav.move(profile, input), moved);
    await assert.rejects(() => nav.move(profile, { ...input, dest: 'Elsewhere.md' }), /different vault move/);
    await assert.rejects(() => vault.read(profile, from), /not found/);
    assert.match((await vault.read(profile, dest)).content, /\[soil\]\(\.\.\/Beds\/Soil\.md#earth "read more"\)/);
    assert.equal((await vault.read(profile, backlink)).content,
      '[[Notes/Herb Plot#plan|beds]] [[Basil patch]] [[Garden]] [direct](<Notes/Herb%20Plot.md#plan> "keep")\r\n\x60[[Beds/Garden]]\x60\r\n');
    await assert.rejects(() => vault.readShared(profile, dest), /No shared note/);
    await assert.rejects(() => vault.readShared(profile, backlink), /No shared note/);

    const draft = await create('Draft.md', 'saved draft');
    const interrupted = { updates: [{ source: 'Draft.md', dest: 'Final.md', version: draft.version, content: 'saved draft' }],
      rewritten: 0, ambiguous: 0 };
    await create('Final.md', 'saved draft');
    store.run('INSERT INTO vault_moves VALUES (?,?,?,?,?,?,?,NULL)',
      profile, 'recovery', 'fixture-journal', 'Draft.md', 'Final.md', draft.version, JSON.stringify(interrupted));
    await assert.rejects(() => create('Other.md', 'blocked until recovered'), /unfinished vault move/);
    const reopened = createVault(directory, store);
    await reopened.recoverChanges();
    await assert.rejects(() => reopened.read(profile, 'Draft.md'), /not found/);
    assert.equal((await reopened.read(profile, 'Final.md')).content, 'saved draft');
    assert.ok(store.one('SELECT finished FROM vault_moves WHERE id=?', 'fixture-journal').finished);
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('vault folders, copies, trash, and restore preserve versions, ownership, and retries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tamanitomo-vault-files-'));
  const store = new Store(':memory:');
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const foreign = store.addProfile({ name: 'Oak', owner: 'Lee', persona: 'Gardener' }).id;
    const vault = createVault(directory, store);
    assert.deepEqual(await vault.mkdir(profile, 'Project/Drafts'), { created: 'Project/Drafts' });
    assert.deepEqual(await vault.folders(profile), ['Project', 'Project/Drafts']);
    assert.deepEqual(await vault.folders(foreign), []);
    const path = 'Project/Drafts/Today.md';
    const note = await vault.write(profile, path, { version: null, content: '\uFEFFExact Markdown\r\n' });
    await vault.share(profile, path, { enabled: true, version: note.version });
    const copyInput = { path, version: note.version, key: 'copy-today' };
    const [copy, replay] = await Promise.all([vault.duplicate(profile, copyInput), vault.duplicate(profile, copyInput)]);
    assert.deepEqual(copy, replay);
    assert.equal(copy.duplicated, 'Project/Drafts/Today copy.md');
    assert.deepEqual(await vault.read(profile, copy.duplicated), { content: '\uFEFFExact Markdown\r\n', version: note.version });
    await assert.rejects(() => vault.readShared(profile, copy.duplicated), /No shared note/);
    const copyTwo = await vault.duplicate(profile, { ...copyInput, key: 'second-copy' });
    assert.equal(copyTwo.duplicated, 'Project/Drafts/Today copy 2.md');

    await assert.rejects(() => vault.trash(profile, { path, version: '0'.repeat(64), key: 'old-edit' }), /changed/);
    const input = { path, version: note.version, key: 'trash-1' };
    const trash = await vault.trash(profile, input);
    assert.deepEqual(await vault.trash(profile, input), trash);
    assert.equal(vault.trashList(profile)[0].id, trash.id);
    assert.deepEqual(vault.trashList(foreign), []);
    await assert.rejects(() => vault.restore(foreign, trash.id), /not found/);
    await assert.rejects(() => vault.read(profile, path), /not found/);
    const replacement = await vault.write(profile, path, { version: null, content: 'New content' });
    await assert.rejects(() => vault.restore(profile, trash.id), /already exists/);
    await vault.trash(profile, { path, version: replacement.version, key: 'trash-replacement' });
    assert.deepEqual(await vault.restore(profile, trash.id), { restored: path, version: note.version });
    assert.deepEqual(await vault.restore(profile, trash.id), { restored: path, version: note.version });
    assert.equal((await vault.read(profile, path)).content, '\uFEFFExact Markdown\r\n');
    await assert.rejects(() => vault.readShared(profile, path), /No shared note/);

    store.run('INSERT INTO vault_file_actions VALUES (?,?,?,?,?,?,?,?,?)', profile, 'recovery', 'fixture-trash',
      path, null, note.version, '\uFEFFExact Markdown\r\n', 'trashing', Date.now());
    const reopened = createVault(directory, store);
    await reopened.recoverChanges();
    await assert.rejects(() => reopened.read(profile, path), /not found/);
    await reopened.restore(profile, 'fixture-trash');
    assert.equal((await reopened.read(profile, path)).version, note.version);
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('vault download and ZIP export require authorization and contain only live profile notes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tamanitomo-vault-export-'));
  const store = new Store(':memory:');
  let service;
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const foreign = store.addProfile({ name: 'Oak', owner: 'Lee', persona: 'Gardener' }).id;
    const vault = createVault(directory, store);
    const path = 'Journál/Őszi kert.md';
    const note = '\uFEFF# Garden\r\nBasil';
    const auth = { Authorization: 'Bearer fixture-token' };
    await vault.write(profile, path, { version: null, content: note });
    const trashed = await vault.write(profile, 'Previously.md', { version: null, content: 'Removed' });
    await vault.trash(profile, { path: 'Previously.md', version: trashed.version, key: 'trash' });
    await vault.write(foreign, 'Secret.md', { version: null, content: 'Another profile' });
    await writeFile(join(await vault.root(profile), '.env'), 'Excluded settings');

    service = createService({ store, vault, token: 'fixture-token', runtime: {} });
    await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + service.server.address().port + '/api/profiles/' + profile + '/vault/';
    assert.equal((await fetch(base + 'export')).status, 401);
    const download = await fetch(base + 'download?path=' + encodeURIComponent(path), { headers: auth });
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), Buffer.from(note));
    assert.match(download.headers.get('content-disposition'), /%C5%90szi%20kert\.md/);

    const archive = await fetch(base + 'export', { headers: auth });
    assert.equal(archive.status, 200);
    assert.equal(archive.headers.get('content-type'), 'application/zip');
    const zip = Buffer.from(await archive.arrayBuffer());
    const footer = zip.subarray(zip.length - 22);
    assert.equal(footer.readUInt32LE(0), 0x06054b50);
    assert.equal(footer.readUInt16LE(10), 1);
    const index = zip.subarray(footer.readUInt32LE(16));
    assert.equal(index.readUInt32LE(0), 0x02014b50);
    assert.equal(index.subarray(46, 46 + index.readUInt16LE(28)).toString(), path);
    const entry = zip.subarray(index.readUInt32LE(42));
    assert.equal(entry.readUInt32LE(0), 0x04034b50);
    const start = 30 + entry.readUInt16LE(26);
    const original = inflateRawSync(entry.subarray(start, start + entry.readUInt32LE(18)));
    assert.deepEqual(original, Buffer.from(note));
    assert.equal(crc32(original), index.readUInt32LE(16));
  } finally {
    if (service) await service.stop();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('folder relocation carries nested files and updates only resolvable links across the subtree', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tamanitomo-vault-folder-'));
  const store = new Store(':memory:');
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const foreign = store.addProfile({ name: 'Oak', owner: 'Lee', persona: 'Gardener' }).id;
    const vault = createVault(directory, store);
    const nav = createVaultNavigation(vault);
    const create = (path, content) => vault.write(profile, path, { version: null, content });
    await vault.mkdir(profile, 'Plots/Empty');
    const before = await create('Plots/Garden.md', '[Soil](Deep/Soil.md#earth) and [Rules](../Rules.md)');
    await create('Plots/Deep/Soil.md', '# Earth');
    await create('Other/Garden.md', '# Other garden');
    await create('Rules.md', '# Rules');
    const outside = await create('Journal.md', '[[Plots/Garden#evening|garden]] [[Garden]] [soil](Plots/Deep/Soil.md)');
    await vault.share(profile, 'Plots/Garden.md', { enabled: true, version: before.version });
    await vault.share(profile, 'Journal.md', { enabled: true, version: outside.version });
    await writeFile(join(await vault.root(profile), 'Plots', 'layout.bin'), Buffer.from([1, 3, 5]));

    const input = { kind: 'folder', path: 'Plots', dest: 'Archive/Season One', key: 'folders' };
    assert.throws(() => nav.move(profile, { ...input, dest: 'Plots/Loop' }), /outside/);
    await assert.rejects(() => nav.move(profile, { ...input, dest: 'Other' }), /already exists/);
    await assert.rejects(() => nav.move(foreign, input), /not found/);
    const moved = await nav.move(profile, input);
    assert.deepEqual(moved, { path: input.dest, rewritten: 3, ambiguous: 1 });
    assert.deepEqual(await nav.move(profile, input), moved);
    assert.ok((await vault.folders(profile)).includes('Archive/Season One/Empty'));
    assert.equal((await vault.read(profile, input.dest + '/Garden.md')).content,
      '[Soil](Deep/Soil.md#earth) and [Rules](../../Rules.md)');
    assert.equal((await vault.read(profile, 'Journal.md')).content,
      '[[Archive/Season One/Garden#evening|garden]] [[Garden]] [soil](Archive/Season%20One/Deep/Soil.md)');
    assert.deepEqual(await readFile(join(await vault.root(profile), input.dest, 'layout.bin')),
      Buffer.from([1, 3, 5]));
    await assert.rejects(() => vault.read(profile, 'Plots/Garden.md'), /not found/);
    await assert.rejects(() => vault.readShared(profile, input.dest + '/Garden.md'), /No shared note/);
    await assert.rejects(() => vault.readShared(profile, 'Journal.md'), /No shared note/);
    const empty = await nav.move(profile, { kind: 'folder', path: input.dest + '/Empty', dest: 'Unused', key: 'empty' });
    assert.equal(empty.path, 'Unused');

    const home = await vault.root(profile);
    const paper = await create('Starting/Paper.md', 'original');
    const interrupted = { notes: [{ path: 'Starting/Paper.md', version: paper.version }],
      updates: [{ source: 'Starting/Paper.md', dest: 'Ending/Paper.md', version: paper.version, content: 'updated' }],
      rewritten: 1, ambiguous: 0 };
    store.run('INSERT INTO vault_moves VALUES (?,?,?,?,?,?,?,NULL)',
      profile, 'resume-folder', 'fixture-tree', 'Starting', 'Ending', 'folder', JSON.stringify(interrupted));
    await writeFile(join(home, 'Starting', '.move-tree-fixture-tree'), 'fixture-tree');
    await rename(join(home, 'Starting'), join(home, 'Ending'));
    const reopened = createVault(directory, store);
    assert.throws(() => reopened.verifyBackupReady(), /unfinished vault move/);
    assert.deepEqual(reopened.pendingMoves(foreign), []);
    await assert.rejects(() => reopened.resumeMove(foreign, 'fixture-tree'), /not found/);
    assert.equal(reopened.pendingMoves(profile)[0].destination, 'Ending');
    await reopened.recoverChanges();
    assert.equal((await reopened.read(profile, 'Ending/Paper.md')).content, 'updated');
    await assert.rejects(() => readFile(join(home, 'Ending', '.move-tree-fixture-tree')), { code: 'ENOENT' });
    assert.deepEqual(await reopened.resumeMove(profile, 'fixture-tree'), { path: 'Ending', rewritten: 1, ambiguous: 0 });
    assert.deepEqual(reopened.pendingMoves(profile), []);
    reopened.verifyBackupReady();
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});
