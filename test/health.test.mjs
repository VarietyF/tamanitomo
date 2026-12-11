import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Outbox } from '../src/outbox.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { HealthWatch } from '../src/health.mjs';

test('watchdog records failed jobs and uncertain sends without interpreting other profiles', async () => {
  let now = Date.parse('2026-03-19T13:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const q = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Gentle' }).id;
    const outbox = new Outbox(store, { transports: new Map([['sample', () => 'unknown']]) });
    outbox.configure(p, { enabled: true, cap: 1, zone: 'UTC', quietStart: '00:00', quietEnd: '00:00' });
    outbox.queue(p, { key: 'one', target: 'sample', body: 'Hello.' });
    await outbox.dispatch(p);
    const health = new HealthWatch(store, { freeBytes: async () => 40_000_000_000 });
    const scheduler = new Scheduler(store, { handlers: new Map([['daily', () => ({ state: 'failed' })]]) });
    scheduler.upsert(p, { kind: 'daily', expression: '* * * * *', zone: 'UTC', paused: false });
    now += 60_000;
    await scheduler.tick();
    await health.run({ profile: p });
    await health.run({ profile: q });
    assert.deepEqual(health.read(p).findings, [{ kind: 'job', job: 'daily', state: 'failed' }, { kind: 'delivery', count: 1 }]);
    assert.deepEqual(health.read(q).findings, []);
  } finally { store.close(); }
});

test('recall drill detects missing old transcript entries without exposing their content', () => {
  let now = Date.parse('2026-01-19T13:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const foreign = store.addProfile({ name: 'Oak', owner: 'Fin', persona: 'Reader' }).id;
    const first = store.addConversation(profile, {}).id;
    const second = store.addConversation(foreign, {}).id;
    const lines = ['Rosemary, lavender, hyacinth and honeysuckle lined the driveway.',
      'Ceramics workshops taught glazing, carving, kneading, and pottery.'];
    for (const [index, line] of lines.entries()) {
      for (const [p, c] of [[profile, first], [foreign, second]]) {
        const { operation } = store.accept(p, c, { key: 'note-' + index, text: line });
        store.finish(operation.id, 'completed', { reply: line });
      }
      now += 3600000;
    }
    now += 31 * 86400000;
    const watch = new HealthWatch(store);
    assert.deepEqual(watch.drill(profile), { checked: now, sampled: 2, misses: [], state: 'ok' });
    const lost = store.all("SELECT seq,content FROM messages WHERE conversation=? AND speaker='owner'", first);
    for (const row of lost) store.run("INSERT INTO owner_transcript(owner_transcript,rowid,content) VALUES ('delete',?,?)", row.seq, row.content);
    const misses = watch.drill(profile);
    assert.equal(misses.state, 'attention');
    assert.equal(misses.misses.length, 2);
    assert.ok(!JSON.stringify(misses).includes('Rosemary'));
    assert.equal(watch.drill(foreign).state, 'ok');
  } finally { store.close(); }
});
