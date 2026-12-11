import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { gzipSync, gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { Outbox } from '../src/outbox.mjs';
import { exportBackup, restoreBackup } from '../src/recovery.mjs';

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
  const { lockInstance } = await import('../src/instance-lock.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'tamanitomo-lock-'));
  try {
    const unlock = lockInstance(dir);
    try { assert.throws(() => lockInstance(dir), /Another service holds/); }
    finally { unlock(); }
    lockInstance(dir)();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
