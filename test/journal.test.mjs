import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Journal, dailyJournal } from '../src/journal.mjs';

test('daily journal saves a dated result with bounded owner-only evidence and one write', async () => {
  let now = Date.parse('2026-03-19T13:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' });
    const q = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Friendly' });
    for (const profile of [p, q]) {
      const thread = store.addConversation(profile.id, {});
      const { operation } = store.accept(profile.id, thread.id, { key: 'first', text: 'Owner message from ' + profile.name });
      store.finish(operation.id, 'completed', { reply: 'Assistant wording' });
    }
    const journal = new Journal(store);
    const calls = [];
    const run = dailyJournal(journal, async input => { calls.push(input); return 'A quiet day.'; });
    now = Date.parse('2026-03-20T04:00:00Z');
    const context = { store, profile: p.id, occurrence: now, zone: 'UTC' };
    assert.equal((await run(context)).state, 'completed');
    assert.equal((await run(context)).state, 'skipped');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].evidence.map(row => row.quote), ['Owner message from Lark']);
    assert.deepEqual(journal.list(p.id, '2026-03-19').map(row => [row.content, row.evidence]),
      [['A quiet day.', calls[0].evidence.map(row => row.id)]]);
    assert.deepEqual(journal.list(q.id), []);
  } finally { store.close(); }
});
