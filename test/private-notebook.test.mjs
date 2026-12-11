import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { PrivateNotebook } from '../src/private-notebook.mjs';
import { WorkWindow } from '../src/work-window.mjs';

test('private notebook work is loopback-gated, revisioned and absent from owner-facing activity', async () => {
  let now = Date.parse('2026-03-19T13:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const q = store.addProfile({ name: 'Oak', owner: 'Jo', persona: 'Reader' }).id;
    const secret = 'A room for working with lavender.';
    const notebook = new PrivateNotebook(store, id => id === p);
    let response = { kind: 'wish', body: secret }, personalRuns = 0;
    const work = new WorkWindow(store, { notebook, generate: async request => {
      if (request.kind === 'notebook') {
        assert.equal(request.profile.id, p);
        return response;
      }
      assert.doesNotMatch(JSON.stringify(request.context), new RegExp(secret.replace('.', '\\.')));
      personalRuns++;
      return { kind: 'rest' };
    } });
    const window = (profile = p) => work.window({ profile, occurrence: now });
    const saved = await window();
    assert.equal(saved.detail, 'Checked private notebook.');
    assert.deepEqual(work.list(p).activities, []);
    assert.deepEqual(notebook.open(p).map(row => row.body), [secret]);
    assert.equal((await window()).state, 'skipped');
    now += 60_000;
    await window();
    await window(q);
    assert.equal(personalRuns, 2);
    assert.deepEqual(notebook.open(q), []);
    now += 3 * 86400000;
    const [existing] = notebook.open(p);
    response = { kind: 'close', id: existing.id, status: 'done', reason: 'Moved to a brighter studio.' };
    await window();
    assert.deepEqual(notebook.open(p), []);
    assert.equal(store.one('SELECT status FROM notebook_closures WHERE entry=?', existing.id).status, 'done');
  } finally { store.close(); }
});
