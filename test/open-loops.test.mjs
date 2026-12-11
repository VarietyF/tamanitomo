import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { OpenLoops } from '../src/open-loops.mjs';

test('open loops preserve revisions, due-date boundaries, and exact current-turn evidence', () => {
  let now = Date.parse('2026-03-19T23:10:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const q = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Reader' }).id;
    const loops = new OpenLoops(store, { zoneOf: () => 'Europe/Budapest' });
    const data = { key: 'first', title: 'Pottery kiln', gentleUse: 'Ask if pottery comes up.',
      due: '2026-03-20T00:00:00+01:00' };
    const first = loops.add(p, data);
    assert.equal(loops.add(p, data).id, first.id);
    assert.throws(() => loops.add(p, { ...data, title: 'Changed' }), /different loop/);
    assert.throws(() => loops.add(p, { ...data, due: '2026-02-31T12:00:00Z' }), /Invalid follow-up/);
    assert.equal(loops.context(p, '')[0].due, true);
    assert.deepEqual(loops.context(q, 'kiln'), []);
    now += 24 * 3600000;
    assert.deepEqual(loops.context(p, ''), []);
    assert.equal(loops.context(p, 'kiln')[0].due, false);

    const change = { key: 'close', state: 'closed', version: first.version, note: 'Resolved' };
    assert.throws(() => loops.revise(q, first.id, change), /not found/);
    assert.equal(loops.revise(p, first.id, change).state, 'closed');
    assert.equal(loops.revise(p, first.id, change).version, 2);
    assert.throws(() => loops.revise(p, first.id, { ...change, key: 'stale' }), /changed/);
    assert.deepEqual(loops.context(p, 'kiln'), []);
    assert.deepEqual(loops.history(p, first.id).map(row => [row.snapshot.state, row.note]), [['closed','Resolved'],['open','']]);

    const conversation = store.addConversation(p, {});
    const { operation } = store.accept(p, conversation.id, { key: 'turn', text: 'Remember to check the glaze.' });
    assert.ok(store.claim(operation.id));
    const input = { title: 'Glaze', gentleUse: 'Ask when it is relevant.', quote: 'check the glaze' };
    assert.throws(() => loops.fromTurn(operation.id, 'call', { ...input, quote: 'invented quote' }), /verbatim/);
    const saved = loops.fromTurn(operation.id, 'call', input);
    assert.equal(saved.status, 'committed');
    assert.deepEqual(loops.fromTurn(operation.id, 'call', input), saved);
    assert.deepEqual(loops.fromTurn(operation.id, 'regenerated-id', input), saved);
    assert.equal(loops.get(p, saved.id).evidence, store.messages(p, conversation.id)[0].id);
  } finally { store.close(); }
});
