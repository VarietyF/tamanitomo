import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Outbox } from '../src/outbox.mjs';
import { AdaptiveQuietHours } from '../src/quiet-hours.mjs';

test('adaptive quiet hours use distinct owner nights, opt-in and one change per occurrence', () => {
  let now = Date.parse('2026-03-20T18:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const peer = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Friendly' }).id;
    const conversation = store.addConversation(profile, {});
    const outbox = new Outbox(store);
    const quiet = new AdaptiveQuietHours(store, outbox);
    const policy = { enabled: false, cap: 3, zone: 'Europe/Budapest', quietStart: '23:00', quietEnd: '08:00' };
    outbox.configure(profile, policy);
    for (let n = 0; n < 5; n++) {
      now = Date.parse('2026-03-20T22:30:00Z') + n * 86400000;
      const { operation } = store.accept(profile, conversation.id, { key: 'evening-' + n, text: 'Good night' });
      store.finish(operation.id, 'completed', { reply: 'Good night' });
    }
    now += 3600000;
    assert.equal(quiet.run({ profile, occurrence: now }).state, 'skipped');
    outbox.configure(profile, { ...policy, adaptive: true });
    assert.equal(quiet.run({ profile, occurrence: now }).state, 'completed');
    assert.equal(outbox.policy(profile).quiet_start, 1410);
    assert.equal(outbox.policy(profile).quiet_end, 480);
    assert.equal(quiet.run({ profile, occurrence: now }).state, 'skipped');
    assert.equal(quiet.history(profile)[0].late_nights, 5);
    assert.deepEqual(quiet.history(peer), []);
  } finally { store.close(); }
});
