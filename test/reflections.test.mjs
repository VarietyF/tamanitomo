import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Journal } from '../src/journal.mjs';
import { Reflections } from '../src/reflections.mjs';

test('closed-month chapters carry forward sparse evidence and save only one supported chapter', async () => {
  let now = Date.parse('2026-03-19T13:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const q = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Friendly' }).id;
    new Journal(store);
    const c = store.addConversation(p, {});
    function say(key, input) {
      const { operation } = store.accept(p, c.id, { key, text: input });
      store.finish(operation.id, 'completed', { reply: 'Assistant wording' });
    }
    say('seed', 'We went to the garden in March.');
    now = Date.parse('2026-04-01T04:00:00Z');
    const history = [];
    const reflections = new Reflections(store, async input => {
      history.push(input);
      return 'I remembered the garden. Carrying forward: the shared walk.';
    });
    const job = () => reflections.run('story', { profile: p, occurrence: now, zone: 'UTC' });
    assert.equal((await job()).state, 'skipped');
    for (let i = 0; i < 12; i++) {
      now = Date.parse('2026-04-05T13:00:00Z') + i * 86400000;
      say('april-' + i, 'An observation worth keeping on the garden walk.');
    }
    say('secret', 'My access token is an invented sample.');
    now = Date.parse('2026-05-01T04:00:00Z');
    assert.equal((await job()).state, 'completed');
    assert.equal((await job()).state, 'skipped');
    assert.equal(history.length, 1);
    assert.deepEqual(history[0].period, { start: '2026-03-01', end: '2026-05-01' });
    assert.equal(history[0].quotes.length, 13);
    assert.doesNotMatch(JSON.stringify(history[0].quotes), /token|Assistant wording/);
    assert.equal(reflections.list(p)[0].evidence.length, 13);
    assert.deepEqual(reflections.list(q), []);
  } finally { store.close(); }
});

test('a weekly reflection includes dated journal evidence and cannot repeat in the same week', async () => {
  const now = Date.parse('2026-03-22T22:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const note = new Journal(store).note(profile, { day: '2026-03-20', key: 'note', content: 'Finished reading a book.' });
    let count = 0;
    const reflections = new Reflections(store, async ({ notes }) => {
      count++;
      assert.equal(notes[0].id, note.id);
      return 'I finished a book this week.';
    });
    assert.equal((await reflections.run('weekly', { profile, occurrence: now, zone: 'UTC' })).state, 'completed');
    assert.equal((await reflections.run('weekly', { profile, occurrence: now, zone: 'UTC' })).state, 'skipped');
    assert.deepEqual(reflections.list(profile, 'weekly')[0].evidence, [note.id]);
    assert.equal(count, 1);
  } finally { store.close(); }
});
