import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { createMaintenance } from '../src/maintenance.mjs';

test('a configured zero-model rollover skips recent contact and retains closed history', async () => {
  let now = Date.parse('2026-03-20T05:30:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' });
    const colleague = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Patient' });
    const thread = store.addConversation(p.id, {});
    const otherThread = store.addConversation(colleague.id, {});
    const { operation } = store.accept(p.id, thread.id, { key: 'first', text: 'Good morning' });
    store.finish(operation.id, 'completed', { reply: 'Hello!' });
    const scheduler = new Scheduler(store, { handlers: createMaintenance() });
    const job = scheduler.upsert(p.id, { kind: 'rollover', expression: '0 6 * * *', zone: 'UTC', paused: false });
    now = Date.parse('2026-03-20T06:00:00Z');
    await Promise.all([scheduler.tick(), scheduler.tick()]);
    assert.deepEqual(scheduler.runs(p.id, job.id).map(x => x.state), ['skipped']);
    assert.equal(store.conversation(p.id, thread.id).closed, null);
    now = Date.parse('2026-03-22T06:00:00Z');
    await scheduler.tick();
    assert.deepEqual(scheduler.runs(p.id, job.id).map(x => x.state), ['completed', 'skipped']);
    assert.equal(store.conversation(p.id, thread.id).closed, now);
    assert.equal(store.conversation(colleague.id, otherThread.id).closed, null);
    assert.deepEqual(store.messages(p.id, thread.id).map(row => row.content), ['Good morning', 'Hello!']);
    assert.throws(() => store.accept(p.id, thread.id, { key: 'second', text: 'Hello' }), /closed/);
    assert.equal(store.accept(p.id, thread.id, { key: 'first', text: 'Good morning' }).created, false);
  } finally { store.close(); }
});

test('scheduler interruption has one durable terminal result and no replay', async () => {
  let now = Date.parse('2026-10-24T05:30:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' });
    let calls = 0;
    const handlers = new Map([['probe', () => { calls++; return { state: 'completed' }; }]]);
    const scheduler = new Scheduler(store, { handlers });
    const job = scheduler.upsert(p.id, { kind: 'probe', expression: '0 8 * * *', zone: 'Europe/Budapest', paused: false });
    now = Date.parse('2026-10-24T06:00:00Z');
    assert.ok(scheduler.claim(job.id, now));
    assert.equal(scheduler.claim(job.id, now), undefined);
    const resumed = new Scheduler(store, { handlers });
    resumed.recover();
    await resumed.tick();
    assert.deepEqual(resumed.runs(p.id, job.id).map(row => row.state), ['interrupted']);
    assert.equal(calls, 0);
    now = Date.parse('2026-10-25T07:00:00Z');
    await resumed.tick();
    assert.deepEqual(resumed.runs(p.id, job.id).map(row => row.state), ['completed', 'interrupted']);
    assert.equal(calls, 1);
  } finally { store.close(); }
});

test('maintenance dispatch continues while a model run occupies one profile slot', async () => {
  let now = Date.parse('2026-03-20T05:30:00Z');
  const store = new Store(':memory:', () => now);
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const calls = [];
    const handlers = new Map([
      ['daily', async () => { calls.push('daily'); await slow; return { state: 'completed' }; }],
      ['checkin', () => { calls.push('checkin'); return { state: 'completed' }; }],
      ['dispatch', () => { calls.push('dispatch'); return { state: 'completed' }; }],
    ]);
    const scheduler = new Scheduler(store, { handlers, modelJobs: ['daily', 'checkin'] });
    for (const [kind, expression] of Object.entries({ daily: '0 6 * * *', checkin: '1 6 * * *', dispatch: '* * * * *' })) {
      scheduler.upsert(profile, { kind, expression, zone: 'UTC', paused: false });
    }
    now = Date.parse('2026-03-20T06:00:00Z');
    scheduler.pump();
    now += 60_000;
    scheduler.pump();
    assert.deepEqual(calls, ['dispatch', 'daily']);
    await new Promise(resolve => setImmediate(resolve));
    scheduler.pump();
    assert.deepEqual(calls, ['dispatch', 'daily', 'dispatch']);
    release();
    await scheduler.drain();
    await scheduler.tick();
    assert.deepEqual(calls, ['dispatch', 'daily', 'dispatch', 'checkin']);
  } finally { release(); store.close(); }
});
