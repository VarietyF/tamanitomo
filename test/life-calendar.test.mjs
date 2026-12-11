import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Presence, presenceRoutine } from '../src/presence.mjs';
import { LifeCalendar } from '../src/life-calendar.mjs';

test('a due weekly commitment interrupts a timed episode and records attendance atomically', async () => {
  let now = Date.parse('2026-03-19T13:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const q = store.addProfile({ name: 'Oak', owner: 'Jo', persona: 'Reader' }).id;
    const presence = new Presence(store);
    const calendar = new LifeCalendar(store, () => 'Europe/Budapest');
    const spec = { weekday: 4, start: '14:15', end: '15:00', activity: 'Pottery class', location: 'Studio', key: 'pottery' };
    const anchor = calendar.add(p, spec);
    assert.equal(calendar.add(p, spec).id, anchor.id);
    assert.throws(() => calendar.add(p, { ...spec, key: 'conflict' }), /overlaps/);
    const prior = presence.record(p, { key: 'morning', previous: null, phase: 'awake', scope: 'private',
      activity: 'Reading', location: 'Home', mood: 'Calm', outfit: [], durationMinutes: 120 });
    let mode = 'bad', calls = 0;
    const pulse = presenceRoutine(presence, 'pulse', async ({ anchor: due }) => {
      calls++;
      assert.equal(due.id, anchor.id);
      if (mode === 'defer') return { phase: 'awake', scope: 'private', activity: 'Resting', location: 'Home',
        mood: 'Tired', outfit: [], anchor: { id: due.id, decision: 'defer', reason: 'Too tired today.' } };
      return { phase: 'awake', scope: 'private', activity: mode === 'bad' ? 'Reading' : due.activity,
        location: due.location, mood: 'Good', outfit: [], durationMinutes: 40, anchor: { id: due.id, decision: 'follow' } };
    }, calendar);
    const tick = () => pulse({ profile: p, store, occurrence: now, zone: 'Europe/Budapest' });
    assert.equal((await tick()).state, 'skipped');
    assert.equal(calls, 0);
    now += 15 * 60000;
    await assert.rejects(tick(), /must match/);
    assert.equal(presence.current(p).id, prior.id);
    assert.equal(calendar.week(p).days[0].commitments[0].decision, undefined);
    mode = 'follow';
    assert.equal((await tick()).state, 'completed');
    assert.equal(calendar.week(p).days[0].commitments[0].episode, presence.current(p).id);
    assert.equal(calendar.week(p).days[0].commitments[0].decision, 'follow');
    assert.equal((await tick()).state, 'skipped');
    assert.equal(calendar.week(q).days[0].commitments.length, 0);
    now += 7 * 86400000;
    mode = 'defer';
    assert.equal((await tick()).state, 'completed');
    assert.equal(calendar.week(p).days[0].commitments[0].reason, 'Too tired today.');
    calendar.retire(p, anchor.id);
    assert.equal(calendar.week(p).days[0].commitments[0].decision, 'defer');
    assert.deepEqual(calendar.list(p), []);
  } finally { store.close(); }
});
