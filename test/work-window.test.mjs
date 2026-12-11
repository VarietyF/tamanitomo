import { createServer } from 'node:http';
import { once } from 'node:events';
import { createPiRuntime } from '../src/pi-runtime.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Outbox } from '../src/outbox.mjs';
import { Journal } from '../src/journal.mjs';
import { createVault } from '../src/vault.mjs';
import { WorkWindow } from '../src/work-window.mjs';
import { Hygiene } from '../src/hygiene.mjs';

test('work windows claim once, recover interrupted reads, and require returned evidence', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tamanitomo-work-'));
  let now = Date.parse('2026-03-19T13:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const other = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Friendly' }).id;
    const vault = createVault(directory, store);
    const note = await vault.write(profile, 'travel.md', { version: null, content: 'The museum opens at 10.' });
    let cited = 'missing';
    let autonomyCalls = 0;
    const work = new WorkWindow(store, { vault, generate: async request => {
      if (request.kind !== 'mission') {
        autonomyCalls++;
        return { kind: 'fictional', title: 'The sketchbook', detail: 'Tried drawing the morning light.' };
      }
      assert.deepEqual(request.notes, [{ id: 'note-1', path: 'travel.md' }]);
      const row = await request.readNote('note-1', 'opens');
      if (row.status !== 'read') return { kind: 'release', detail: 'Selected note ' + row.status };
      assert.equal(row.excerpt, 'The museum opens at 10.');
      return { kind: 'answer', answer: 'The museum opens at 10.', sources: [cited] };
    } });
    const input = { key: 'first', question: 'When does the museum open?', paths: ['travel.md'] };
    await assert.rejects(work.request(other, input), /not found/i);
    const mission = await work.request(profile, input);
    assert.equal((await work.request(profile, input)).id, mission.id);
    assert.equal(work.claim(profile).id, mission.id);
    assert.equal(work.claim(profile), undefined);
    work.recover();
    assert.equal(work.list(profile).missions[0].state, 'pending');
    const tick = () => work.window({ profile, occurrence: now });
    assert.equal((await tick()).state, 'failed');
    assert.equal(work.list(profile).missions[0].state, 'pending');
    cited = 'note-1';
    assert.equal((await tick()).state, 'completed');
    assert.deepEqual(work.list(profile).missions[0].result.sources, [{ path: 'travel.md', version: note.version }]);
    assert.deepEqual(work.list(other).missions, []);
    const later = await work.request(profile, { ...input, key: 'later' });
    await vault.write(profile, 'travel.md', { version: note.version, content: 'New content should stay private.' });
    assert.equal((await tick()).state, 'skipped');
    const pending = work.list(profile).missions.find(row => row.id === later.id);
    assert.equal(pending.state, 'pending');
    assert.equal(pending.detail, 'Selected note changed');
    assert.equal((await work.autonomy({ profile, occurrence: now })).state, 'completed');
    assert.equal((await work.autonomy({ profile, occurrence: now + 3600000 })).state, 'skipped');
    assert.equal(autonomyCalls, 1);
    now += 4 * 3600000;
    assert.equal((await work.autonomy({ profile, occurrence: now })).state, 'completed');
    assert.equal(autonomyCalls, 2);

    const journal = new Journal(store);
    const older = journal.note(profile, { key: 'old', day: '2025-01-03', content: 'Lifetime entry' });
    journal.note(profile, { key: 'recent', day: '2026-03-19', content: 'Recent entry' });
    const hygiene = new Hygiene(store);
    const archive = () => hygiene.run({ profile, occurrence: now, zone: 'UTC' });
    assert.equal(archive().state, 'completed');
    assert.equal(archive().state, 'skipped');
    assert.equal(journal.entry(profile, older.id).content, 'Lifetime entry');
    assert.deepEqual(journal.list(profile).map(row => row.day), ['2026-03-19']);
    assert.deepEqual(hygiene.list(profile), [{ month: '2025-01', journal: 1, activities: 0 }]);
    assert.deepEqual(hygiene.list(other), []);
    now = Date.parse('2026-03-28T13:00:00Z');
    assert.equal(archive().state, 'completed');
    assert.equal(hygiene.list(profile, '2026-03').activities.length, 2);
    assert.deepEqual(work.list(profile).activities, []);
    assert.equal(hygiene.list(profile, '2025-01').journal[0].id, older.id);
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});

test('Pi obtains mission evidence through its selected-note tool before a result can commit', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tamanitomo-pi-mission-'));
  const requests = [];
  const content = 'The museum closes at 17:00.';
  const provider = createServer(async (req, res) => {
    const buffers = [];
    for await (const chunk of req) buffers.push(chunk);
    const input = JSON.parse(Buffer.concat(buffers));
    requests.push(input);
    const first = requests.length === 1;
    const delta = first ? { role: 'assistant', tool_calls: [{ index: 0, id: 'mission-read', type: 'function',
      function: { name: 'read_mission_note', arguments: JSON.stringify({ note: 'note-1', phrase: 'closes' }) } }] }
      : { role: 'assistant', content: JSON.stringify({ kind: 'answer', answer: content, sources: ['note-1'] }) };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [part, finish_reason] of [[delta, null], [{}, first ? 'tool_calls' : 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'mission-fixture', model: input.model,
        choices: [{ index: 0, delta: part, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  const store = new Store(':memory:');
  try {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const runtime = await createPiRuntime({ directory, store, model: 'mission-fixture',
      baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1' });
    const vault = createVault(directory, store);
    const work = new WorkWindow(store, { vault, generate: runtime.independent });
    const note = await vault.write(profile, 'hours.md', { version: null, content });
    await work.request(profile, { key: 'question', question: 'When does the museum close?', paths: ['hours.md'] });
    assert.equal((await work.window({ profile, occurrence: store.clock() })).state, 'completed');
    assert.equal(requests.length, 2);
    assert.ok(!JSON.stringify(requests[0].messages).includes(content));
    assert.deepEqual(requests[0].tools.map(row => row.function.name), ['read_mission_note']);
    assert.match(JSON.stringify(requests[1].messages.at(-1)), /The museum closes at 17:00/);
    assert.deepEqual(work.list(profile).missions[0].result,
      { answer: content, sources: [{ path: 'hours.md', version: note.version }] });
  } finally { store.close(); await new Promise(resolve => provider.close(resolve)); await rm(directory, { recursive: true, force: true }); }
});

test('autonomy queues one opted-in text with a recorded activity and never sends it directly', async () => {
  let now = Date.parse('2026-03-19T13:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const other = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Reader' }).id;
    const sent = [];
    const outbox = new Outbox(store, { transports: new Map([['fake', message => { sent.push(message); return 'sent'; }]]) });
    let enabledInPrompt;
    let scope = 'public';
    const work = new WorkWindow(store, { outbox, outreachTarget: id => id === profile ? 'fake' : null,
      presence: { current: () => ({ at: now, activity: 'Sketching', location: 'Park', mood: 'Calm', scope }) },
      generate: async ({ context }) => {
        enabledInPrompt = context.canSuggestOutreach;
        return { kind: 'fictional', title: 'Notebook', detail: 'Drew the old tree in ink.',
          outreach: { body: 'I tried ink for the sketch today.', ttlHours: 2 } };
      },
    });
    const tick = (id = profile) => work.autonomy({ profile: id, occurrence: now });
    assert.equal((await tick()).state, 'completed');
    assert.equal(enabledInPrompt, false);
    assert.deepEqual(outbox.list(profile), []);
    const policy = { enabled: true, cap: 1, zone: 'UTC', quietStart: '23:00', quietEnd: '08:00' };
    outbox.configure(profile, policy);
    outbox.configure(other, policy);
    now += 60_000;
    scope = 'private';
    await tick();
    assert.equal(enabledInPrompt, false);
    assert.deepEqual(outbox.list(profile), []);
    scope = 'public';
    now += 60_000;
    await tick(other);
    assert.equal(enabledInPrompt, false);
    assert.deepEqual(outbox.list(other), []);
    const completed = await tick();
    assert.match(completed.detail, /Queued one text/);
    assert.equal(enabledInPrompt, true);
    assert.equal((await tick()).state, 'skipped');
    assert.equal(outbox.list(profile).length, 1);
    assert.equal(sent.length, 0);
    assert.equal((await outbox.dispatch(profile)).state, 'completed');
    assert.equal(sent.length, 1);
  } finally { store.close(); }
});
