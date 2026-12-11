import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Relationship } from '../src/relationship.mjs';

test('relationship meters retain bounded daily updates and subtract overlapping dated absences once', () => {
  let now = Date.parse('2026-03-19T13:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const q = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Friendly' }).id;
    const relationship = new Relationship(store);
    const c = store.addConversation(p, {});
    for (let i = 0; i < 10; i++) {
      const { operation } = store.accept(p, c.id, { key: String(i), text: 'Duplicate owner message that only counts once' });
      store.finish(operation.id, 'completed', { reply: 'Noted' });
    }
    const tick = () => relationship.run({ profile: p, occurrence: now, zone: 'UTC' });
    tick();
    assert.equal(store.one('SELECT turns FROM contact_days WHERE profile=?', p).turns, 1);
    const rupture = relationship.record(p, { kind: 'rupture', topic: 'understanding', note: 'The exchange was upsetting.', strength: 1 });
    assert.throws(() => relationship.record(q, { kind: 'repair', topic: 'understanding', note: 'Not mine.', strength: 1, related: rupture.id }), /not found/);
    tick();
    const [before] = relationship.read(p).meters;
    assert.equal(before.data.values.hurt, 0.3);
    assert.ok(before.data.targets.hurt > 0.3);
    const time = stamp => new Date(now + stamp * 3600000).toISOString();
    relationship.absence(p, { starts: time(1), ends: time(6), reason: 'Travel' });
    relationship.absence(p, { starts: time(4), ends: time(10), reason: 'Travel' });
    now += 11 * 3600000;
    tick();
    assert.equal(relationship.read(p).meters[0].data.unexplainedHours, 2);
    relationship.record(p, { kind: 'repair', topic: 'understanding', note: 'We talked through it.', strength: 1, related: rupture.id });
    tick();
    assert.ok(relationship.read(p).meters[0].data.targets.hurt < before.data.targets.hurt);
    assert.deepEqual(relationship.read(q).meters, []);
  } finally { store.close(); }
});
