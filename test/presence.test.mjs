import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Presence, presenceRoutine } from '../src/presence.mjs';

const awake = { phase: 'awake', scope: 'private', activity: 'Reading', location: 'At home', mood: 'Calm', outfit: [] };

test('presence stays fictional, validates clothing ownership, and rejects stale updates', () => {
  const store = new Store(':memory:');
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const q = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Gentle' }).id;
    const jacket = new Presence(store);
    const coat = jacket.addClothes(p, { name: 'Coat', coverage: 'upper' });
    const dress = jacket.addClothes(p, { name: 'Dress', coverage: 'full' });
    assert.throws(() => jacket.record(p, { ...awake, scope: 'public', outfit: [coat.id], previous: null, key: 'a' }), /coverage/);
    const first = jacket.record(p, { ...awake, scope: 'public', outfit: [dress.id], previous: null, key: 'b' });
    assert.equal(first.fictional, true);
    assert.deepEqual(jacket.record(p, { ...awake, scope: 'public', outfit: [dress.id], previous: null, key: 'b' }), first);
    assert.throws(() => jacket.record(p, { ...awake, previous: null, key: 'c' }), /changed/);
    assert.throws(() => jacket.record(q, { ...awake, outfit: [dress.id], previous: null, key: 'a' }), /outside/);
    assert.deepEqual(jacket.history(q), []);
  } finally { store.close(); }
});

test('one unattended routine persists provenance and a pulse skips sleeping without calling the model', async () => {
  const store = new Store(':memory:');
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const presence = new Presence(store);
    const input = { store, profile: p, occurrence: 5000, zone: 'UTC' };
    const sleep = { ...awake, phase: 'asleep', activity: 'Sleeping' };
    assert.equal((await presenceRoutine(presence, 'winddown', async () => sleep)(input)).state, 'completed');
    assert.equal((await presenceRoutine(presence, 'pulse', async () => assert.fail('Model called'))(input)).state, 'skipped');
    const wake = presenceRoutine(presence, 'wake', async () => awake);
    assert.equal((await wake(input)).state, 'completed');
    assert.deepEqual(presence.history(p).map(row => row.source), ['wake', 'winddown']);
    assert.deepEqual(store.conversations(p), []);
  } finally { store.close(); }
});
