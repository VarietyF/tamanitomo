import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Outbox } from '../src/outbox.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { defaultSchedules } from '../src/routine-defaults.mjs';
import { AdaptiveQuietHours } from '../src/quiet-hours.mjs';

test('default routines follow adaptive quiet hours, preserve manual schedules, and respect opt-in', () => {
  let now = Date.parse('2026-03-20T18:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const peer = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Friendly' }).id;
    const conversation = store.addConversation(profile, {});
    const handlers = new Map(Object.keys(defaultSchedules({ quiet_start: 1380, quiet_end: 480 })).map(kind => [kind, () => {}]));
    const scheduler = new Scheduler(store, { handlers, modelJobs: ['wake', 'winddown', 'pulse', 'timeline'] });
    const outbox = new Outbox(store, { onPolicyChange: (id, policy) => scheduler.syncQuiet(id, policy) });
    const seed = () => scheduler.seed(profile, { zone: 'Europe/Budapest', background: false }, zone => outbox.initializePolicy(profile, zone));
    assert.equal(seed().length, 20);
    assert.deepEqual(seed(), []);
    assert.deepEqual(scheduler.list(peer), []);
    const job = kind => scheduler.list(profile).find(row => row.kind === kind);
    assert.equal(job('pulse').paused, 1);
    assert.equal(job('hygiene').paused, 0);
    assert.equal(job('timeline_cleanup').paused, 1);
    assert.equal(job('winddown').expression, '40 22 * * *');
    scheduler.upsert(profile, { ...job('winddown'), paused: false });
    scheduler.upsert(profile, { ...job('rollover'), expression: '5 7 * * *', paused: false });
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
    assert.equal(job('winddown').expression, '10 23 * * *');
    assert.equal(job('winddown').paused, 0);
    assert.equal(job('rollover').expression, '5 7 * * *');
    assert.equal(quiet.run({ profile, occurrence: now }).state, 'skipped');
    assert.equal(quiet.history(profile)[0].late_nights, 5);
    assert.deepEqual(quiet.history(peer), []);
  } finally { store.close(); }
});
