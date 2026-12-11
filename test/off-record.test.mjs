import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { OffRecord } from '../src/off-record.mjs';
import { Outbox } from '../src/outbox.mjs';
import { Checkin } from '../src/checkin.mjs';

test('private conversation records counts but no words, holds outreach, and stays out of reflection', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tamanitomo-off-record-'));
  const path = join(directory, 'db.sqlite');
  const store = new Store(path);
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const other = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Friendly' }).id;
    const offRecord = new OffRecord(store, async ({ current }) => {
      assert.equal(current, 'unique private owner words');
      return 'unique private companion words';
    });
    let sent = 0;
    const outbox = new Outbox(store, { offRecord, transports: new Map([['sample', () => { sent++; return 'sent'; }]]) });
    outbox.configure(profile, { enabled: true, cap: 1, zone: 'UTC', quietStart: '00:00', quietEnd: '00:00' });
    outbox.queue(profile, { key: 'one', target: 'sample', body: 'Hello.' });
    const stretch = offRecord.start(profile);
    await assert.rejects(() => offRecord.turn(other, stretch.id, { text: 'Wrong profile' }), /unavailable/);
    await offRecord.turn(profile, stretch.id, { text: 'unique private owner words' });
    assert.equal(offRecord.active(profile).owner_count, 1);
    assert.equal(offRecord.active(profile).companion_count, 1);
    assert.deepEqual(store.conversations(profile), []);
    const checkin = new Checkin(store, async () => assert.fail('Private input must not trigger reflection'));
    assert.equal((await checkin.run({ profile })).state, 'skipped');
    assert.equal((await outbox.dispatch(profile)).state, 'skipped');
    offRecord.end(profile, stretch.id);
    assert.equal((await outbox.dispatch(profile)).state, 'completed');
    assert.equal(sent, 1);
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    assert.doesNotMatch((await readFile(path)).toString(), /unique private (?:owner|companion) words/);
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('private chat keeps at most one authenticated line and never uses an unavailable model', async () => {
  let available = false;
  const store = new Store(':memory:');
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const other = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Reader' }).id;
    let calls = 0;
    const offRecord = new OffRecord(store, async () => { calls++; return 'My single selected line.\nAnother private line.'; },
      { available: () => available });
    assert.throws(() => offRecord.start(profile), /loopback-only/);
    assert.equal(offRecord.active(profile), null);
    available = true;
    const stretch = offRecord.start(profile);
    available = false;
    await assert.rejects(offRecord.turn(profile, stretch.id, { text: 'Not transmitted' }), /loopback-only/);
    assert.equal(calls, 0);
    available = true;
    const result = await offRecord.turn(profile, stretch.id, { text: 'A different private line.' });
    const picked = result.keepable.find(row => row.line === 'My single selected line.');
    assert.throws(() => offRecord.keep(profile, stretch.id, { ...picked, line: 'Forged' }), /Choose a line/);
    assert.throws(() => offRecord.keep(other, stretch.id, picked), /unavailable/);
    assert.equal(offRecord.keep(profile, stretch.id, picked).line, picked.line);
    assert.equal(offRecord.keep(profile, stretch.id, picked).line, picked.line);
    assert.throws(() => offRecord.keep(profile, stretch.id, result.keepable[0]), /already kept/);
    assert.deepEqual(offRecord.kept(other), []);
    offRecord.end(profile, stretch.id);
    assert.deepEqual(offRecord.kept(profile).map(row => row.line), [picked.line]);
    assert.deepEqual(store.conversations(profile), []);
    offRecord.forget(profile, stretch.id);
    assert.deepEqual(offRecord.kept(profile), []);
  } finally { store.close(); }
});
