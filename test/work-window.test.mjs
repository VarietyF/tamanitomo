import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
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
      assert.equal(request.notes[0].excerpt, 'The museum opens at 10.');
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
