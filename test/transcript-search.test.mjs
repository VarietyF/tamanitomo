import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';

test('transcript recall ranks complete matches above recent noise and migrates older records', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'tamanitomo-transcript-'));
  const database = join(temporary, 'companion.sqlite');
  let store = new Store(database);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const q = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Reader' }).id;
    const thread = store.addConversation(p, {}).id;
    const other = store.addConversation(q, {}).id;
    function write(profile, conversation, index, line) {
      const { operation } = store.accept(profile, conversation, { key: String(index), text: line });
      store.finish(operation.id, 'completed', { reply: 'This assistant reply contains lavender hársfa ceramic.' });
      return operation.id;
    }
    const original = 'Lavender and hársfa grow by the old ceramic pot.';
    write(p, thread, 'old', original);
    write(p, thread, 'two', 'A ceramic pot for hársfa in spring.');
    for (let n = 0; n < 20; n++) write(p, thread, n, 'A recent message about lavender ' + n);
    write(q, other, 'foreign', 'A different profile: lavender hársfa ceramic.');
    const current = write(p, thread, 'latest', 'What did I say about lavender harsfa ceramic?');
    function earliest() {
      const [old, pair, ...rest] = store.recallTranscript(p, 'lavender harsfa ceramic', current);
      assert.equal(old.tier, 'all');
      assert.equal(old.quote, original);
      assert.equal(pair.tier, 'multiple');
      assert.equal(rest.length, 6);
      assert.ok(rest.every(row => row.tier === 'any' && row.quote.includes('recent message')));
    }
    earliest();
    store.db.exec('DROP TRIGGER index_owner_message; DROP TRIGGER unindex_owner_message; DROP TABLE owner_transcript');
    store.close();
    store = new Store(database);
    earliest();
  } finally { store.close(); await rm(temporary, { recursive: true, force: true }); }
});
