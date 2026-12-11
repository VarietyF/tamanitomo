import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Checkin } from '../src/checkin.mjs';

test('settled reflection preserves concurrent owner input and only accepted facts enter recall', async () => {
  let now = Date.parse('2026-03-19T13:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const q = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Friendly' }).id;
    const conversation = store.addConversation(p, {});
    function say(key, text) {
      const { operation } = store.accept(p, conversation.id, { key, text });
      store.finish(operation.id, 'completed', { reply: 'Assistant guesses my tea is mint.' });
    }
    say('one', 'I prefer jasmine tea.');
    let attempts = 0;
    const checkin = new Checkin(store, async ({ evidence }) => {
      attempts++;
      if (attempts === 1) return [{ evidence: evidence[0].id, quote: 'mint', statement: 'Sam likes mint' }];
      if (attempts === 2) {
        say('two', 'My dog is named Leo.');
        return [{ evidence: evidence[0].id, quote: 'I prefer jasmine tea', statement: 'Sam prefers jasmine tea' }];
      }
      assert.deepEqual(evidence.map(row => row.excerpt), ['My dog is named Leo.']);
      return [];
    });
    assert.equal((await checkin.run({ profile: p })).state, 'skipped');
    assert.equal(attempts, 0);
    now += 20 * 60 * 1000;
    await assert.rejects(() => checkin.run({ profile: p }), /did not quote supplied evidence/);
    assert.deepEqual(checkin.list(p), []);
    assert.equal((await checkin.run({ profile: p })).state, 'completed');
    const [item] = checkin.list(p);
    assert.deepEqual(store.facts(p), []);
    assert.throws(() => checkin.review(q, item.id, 'accept'), /not found/);
    const accepted = checkin.review(p, item.id, 'accept');
    assert.deepEqual(checkin.review(p, item.id, 'accept'), accepted);
    assert.throws(() => checkin.review(p, item.id, 'dismiss'), /already reviewed/);
    assert.equal(store.facts(p)[0].statement, 'Sam prefers jasmine tea');
    assert.equal((await checkin.run({ profile: p })).state, 'skipped');
    now += 20 * 60 * 1000;
    assert.equal((await checkin.run({ profile: p })).state, 'completed');
    assert.equal((await checkin.run({ profile: p })).state, 'skipped');
    assert.equal(attempts, 3);
  } finally { store.close(); }
});
