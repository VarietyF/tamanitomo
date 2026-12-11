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
