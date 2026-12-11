import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { FictionalCast } from '../src/fictional-cast.mjs';
import { Presence, presenceRoutine } from '../src/presence.mjs';
import { WorkWindow } from '../src/work-window.mjs';

test('autonomous characters recur through profile-owned episode meetings and survive retirement in history', async () => {
  let now = Date.parse('2026-03-19T13:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const q = store.addProfile({ name: 'Oak', owner: 'Jo', persona: 'Reader' }).id;
    const cast = new FictionalCast(store);
    const presence = new Presence(store, { cast });
    const data = { kind: 'new_person', name: 'Iona', role: 'Pottery tutor', description: 'Patient with beginner potters.', cadence: 7 };
    const work = new WorkWindow(store, { cast, presence, generate: async request => {
      assert.equal(request.context.canIntroduce, true);
      return data;
    } });
    assert.equal((await work.window({ profile: p, occurrence: now })).state, 'completed');
    assert.equal((await work.window({ profile: p, occurrence: now })).state, 'skipped');
    const [person] = cast.list(p);
    assert.equal(person.lastSeen, null);
    const episode = { phase: 'awake', scope: 'private', activity: 'Pottery class', location: 'Studio',
      mood: 'Calm', outfit: [], people: [person.id] };
    assert.throws(() => presence.record(q, { ...episode, key: 'wrong', previous: null }), /unavailable/);
    assert.equal(presence.current(q), null);
    const pulse = presenceRoutine(presence, 'pulse', async ({ cast: due }) => {
      assert.equal(due[0].id, person.id);
      return episode;
    });
    assert.equal((await pulse({ store, profile: p, occurrence: now, zone: 'UTC' })).state, 'completed');
    assert.equal(cast.list(p)[0].lastSeen, now);
    assert.deepEqual(cast.context(p, null, now), []);
    now += 7 * 86400000;
    assert.equal(cast.context(p, null, now)[0].name, 'Iona');
    cast.retire(p, person.id);
    assert.deepEqual(cast.list(p), []);
    assert.deepEqual(presence.history(p)[0].people, [person.id]);
    assert.throws(() => cast.retire(q, person.id), /not found/);
  } finally { store.close(); }
});
