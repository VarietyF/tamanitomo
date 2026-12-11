import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
import { gzipSync, gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { Outbox } from '../src/outbox.mjs';
import { createVault } from '../src/vault.mjs';
import { lockInstance } from '../src/instance-lock.mjs';
import { exportBackup, restoreBackup, exportWorkspace, restoreWorkspace } from '../src/recovery.mjs';

test('online snapshot verifies integrity and restores history, with jobs and outreach paused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tamanitomo-recovery-'));
  const original = join(dir, 'companion.sqlite');
  const archive = join(dir, 'archive');
  const restored = join(dir, 'restored.sqlite');
  const tampered = join(dir, 'tampered');
  const store = new Store(original);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' });
    const thread = store.addConversation(p.id, {});
    const { operation } = store.accept(p.id, thread.id, { key: 'first', text: 'My favorite tea is mint.' });
    store.finish(operation.id, 'completed', { reply: 'Noted.' });
    const handlers = new Map([['probe', () => ({ state: 'completed' })]]);
    new Scheduler(store, { handlers }).upsert(p.id, { kind: 'probe', expression: '0 6 * * *', zone: 'UTC', paused: false });
    new Outbox(store).configure(p.id, { enabled: true, cap: 1, zone: 'UTC', quietStart: '23:00', quietEnd: '08:00' });
    await exportBackup(original, archive);
    await assert.rejects(() => exportBackup(original, archive), /exist/i);
    const envelope = JSON.parse(gunzipSync(await readFile(archive)));
    envelope.sha256 = '0'.repeat(64);
    await writeFile(tampered, gzipSync(JSON.stringify(envelope)));
    await assert.rejects(() => restoreBackup(tampered, restored), /integrity/);
    const result = await restoreBackup(archive, restored);
    assert.equal(result.automation, 'paused');
    await assert.rejects(() => restoreBackup(archive, restored), /exist/i);
    const copy = new Store(restored);
    try {
      assert.deepEqual(copy.messages(p.id, thread.id).map(x => x.content), ['My favorite tea is mint.', 'Noted.']);
      assert.equal(new Scheduler(copy, { handlers }).list(p.id)[0].paused, 1);
      assert.equal(new Outbox(copy).policy(p.id).enabled, 0);
    } finally { copy.close(); }
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});

test('one running service owns the data directory until it closes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tamanitomo-lock-'));
  try {
    const unlock = lockInstance(dir);
    try { assert.throws(() => lockInstance(dir), /Another service holds/); }
    finally { unlock(); }
    lockInstance(dir)();
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('workspace recovery restores exact vault versions and suppresses inherited automation or pending external replies', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tamanitomo-workspace-'));
  const home = join(dir, 'source');
  await mkdir(home);
  const original = join(home, 'companion.sqlite');
  const archive = join(dir, 'workspace.tgz');
  const unsafe = join(dir, 'tampered.tgz');
  const store = new Store(original);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' });
    const q = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Reader' });
    const vault = createVault(home, store);
    const content = '# Precise content\r\n\r\nHársfa 🌿\r\n';
    const versioned = await vault.write(p.id, 'Journal/Trees.md', { version: null, content });
    await vault.share(p.id, 'Journal/Trees.md', { enabled: true, version: versioned.version });
    await vault.mkdir(q.id, 'Journal/Empty');
    await vault.write(q.id, 'Journal/Trees.md', { version: null, content: 'Other profile note' });
    await mkdir(join(home, 'pi-workspace'));
    await writeFile(join(home, 'pi-workspace', 'auth.json'), 'CREDENTIAL-FIXTURE');
    await writeFile(join(home, 'vault', p.id, 'private.txt'), 'NONVAULT-FIXTURE');
    const { operation } = store.acceptExternal(p.id, { channel: 'telegram', place: 'Test', externalId: 'message', content: 'Hello' });
    assert.equal(store.finish(operation.id, 'completed', { reply: 'Fixture reply.' }), true);
    assert.deepEqual(store.externalReplies('telegram').map(row => row.operation), [operation.id]);
    const unlock = lockInstance(home);
    try { await assert.rejects(exportWorkspace(home, archive), /Another service holds/); }
    finally { unlock(); }
    const result = await exportWorkspace(home, archive);
    assert.equal(result.notes, 2);
    const data = gunzipSync(await readFile(archive)).toString();
    assert.doesNotMatch(data, /CREDENTIAL-FIXTURE|NONVAULT-FIXTURE/);
    const records = data.trimEnd().split('\n').map(JSON.parse);
    records.find(row => row.kind === 'note').path = '../outside.md';
    await writeFile(unsafe, gzipSync(records.map(row => JSON.stringify(row)).join('\n') + '\n'));
    const before = (await readdir(dir)).sort();
    await assert.rejects(restoreWorkspace(unsafe, dir), /ordinary vault/);
    assert.deepEqual((await readdir(dir)).sort(), before);

    const restored = await restoreWorkspace(archive, dir);
    assert.equal(restored.automation, 'paused');
    assert.equal(restored.notes, 2);
    const copy = new Store(join(restored.restored, 'companion.sqlite'));
    try {
      const restoredVault = createVault(restored.restored, copy);
      assert.deepEqual(await restoredVault.readShared(p.id, 'Journal/Trees.md'), { content, version: versioned.version });
      assert.ok((await restoredVault.folders(q.id)).includes('Journal/Empty'));
      assert.equal((await restoredVault.read(q.id, 'Journal/Trees.md')).content, 'Other profile note');
      assert.deepEqual(copy.externalReplies('telegram'), []);
    } finally { copy.close(); }
  } finally { store.close(); await rm(dir, { recursive: true, force: true }); }
});
