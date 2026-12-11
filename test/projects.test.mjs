import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createPiRuntime } from '../src/pi-runtime.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { createVault } from '../src/vault.mjs';
import { Projects } from '../src/projects.mjs';
import { WorkWindow } from '../src/work-window.mjs';

test('work windows record one grounded local-day project step, preserve history, and reject stale or cross-profile sources', async () => {
  const root = await mkdtemp(join(tmpdir(), 'projects-'));
  let now = Date.parse('2026-03-19T21:59:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const q = store.addProfile({ name: 'Oak', owner: 'Jo', persona: 'Reader' }).id;
    const vault = createVault(root, store);
    const original = await vault.write(p, 'Garden.md', { version: null, content: 'Basil needs direct sun.' });
    await vault.write(p, 'Other.md', { version: null, content: 'A separate project.' });
    const projects = new Projects(store, vault);
    const input = { key: 'start', title: 'Herb bed', category: 'learning', premise: 'Learn how to plan an herb bed.',
      weeks: 4, paths: ['Garden.md'] };
    const project = await projects.start(p, input);
    assert.equal((await projects.start(p, input)).id, project.id);
    await assert.rejects(projects.start(q, input), /not found/i);
    const second = await projects.start(p, { ...input, title: 'Separate', key: 'second', paths: ['Other.md'] });
    await assert.rejects(projects.start(p, { ...input, title: 'Third', key: 'third' }), /Two projects/);
    let mode = 'wrong';
    const work = new WorkWindow(store, { vault, projects, generate: async request => {
      const scope = request.projects?.find(row => row.id === project.id);
      if (!scope) return { kind: 'rest' };
      const target = mode === 'wrong' ? request.projects.find(row => row.id === second.id) : scope;
      const note = target.notes[0].id;
      const result = await request.readProject(note);
      if (result.status !== 'read') {
        return { kind: 'project', id: scope.id, basis: 'thought', obstacle: 'The source changed.', nextAction: 'Ask for a refreshed note.' };
      }
      return { kind: 'project', id: scope.id, basis: 'tool_evidence', result: result.excerpt,
        nextAction: 'Map sunny spots.', sources: [note] };
    } });
    const window = () => work.window({ profile: p, occurrence: now, zone: 'Europe/Budapest' });
    await assert.rejects(window(), /evidence/);
    assert.deepEqual(projects.history(p, project.id), []);
    mode = 'right';
    assert.equal((await window()).state, 'completed');
    assert.equal((await window()).state, 'skipped');
    const [first] = projects.history(p, project.id);
    assert.equal(first.details.evidence[0].version, original.version);
    assert.equal(first.details.result, 'Basil needs direct sun.');
    assert.equal(projects.get(p, project.id).next_action, 'Map sunny spots.');
    assert.throws(() => projects.history(q, project.id), /not found/);
    assert.throws(() => projects.close(p, project.id, { key: 'end', revision: 0, status: 'resolved', result: 'Done' }, 'UTC'), /changed/);
    now += 24 * 3600000;
    await vault.write(p, 'Garden.md', { version: original.version, content: 'Private changed content.' });
    assert.equal((await window()).state, 'completed');
    const [latest] = projects.history(p, project.id);
    assert.equal(latest.details.obstacle, 'The source changed.');
    assert.deepEqual(latest.details.evidence, []);
    await projects.repin(p, project.id, { key: 'pin', revision: 2 }, 'Europe/Budapest');
    now += 24 * 3600000;
    assert.equal((await window()).state, 'completed');
    assert.equal(projects.history(p, project.id)[0].details.result, 'Private changed content.');
    const request = { key: 'end', revision: 4, status: 'resolved', result: 'Herb bed planned.' };
    assert.equal(projects.close(p, project.id, request, 'UTC'), projects.close(p, project.id, request, 'UTC'));
    assert.equal(projects.get(p, project.id).status, 'resolved');
  } finally { store.close(); await rm(root, { force: true, recursive: true }); }
});

test('Pi reads a selected note through the project-only tool before saving evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'project-model-'));
  const store = new Store(':memory:');
  const requests = [];
  let project;
  const provider = createServer(async (req, res) => {
    const buffers = [];
    for await (const chunk of req) buffers.push(chunk);
    const input = JSON.parse(Buffer.concat(buffers));
    requests.push(input);
    const source = project.id + ':1';
    const first = requests.length === 1;
    const delta = first ? { role: 'assistant', tool_calls: [{ index: 0, id: 'notes', type: 'function',
      function: { name: 'read_project_note', arguments: JSON.stringify({ note: source, phrase: 'porcelain' }) } }] }
      : { role: 'assistant', content: JSON.stringify({ kind: 'project', id: project.id, basis: 'tool_evidence',
        result: 'Use clean water for porcelain.', nextAction: 'Prepare the bowl.', sources: [source] }) };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [part, finish_reason] of [[delta, null], [{}, first ? 'tool_calls' : 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', model: input.model,
        choices: [{ index: 0, delta: part, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const vault = createVault(root, store);
    const note = await vault.write(p, 'Studio.md', { version: null, content: 'Use clean water for porcelain.' });
    const projects = new Projects(store, vault);
    project = await projects.start(p, { key: 'studio', title: 'Studio practice', category: 'learning',
      premise: 'Learn the basics of working with clay.', weeks: 4, paths: ['Studio.md'] });
    const runtime = await createPiRuntime({ directory: root, store,
      baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1', model: 'project-fixture' });
    const work = new WorkWindow(store, { vault, projects, generate: runtime.independent });
    assert.equal((await work.window({ profile: p, occurrence: store.clock() })).state, 'completed');
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0].tools.map(tool => tool.function.name), ['read_project_note']);
    assert.doesNotMatch(JSON.stringify(requests[0].messages), /clean water/);
    assert.match(JSON.stringify(requests[1].messages.at(-1)), /clean water/);
    assert.deepEqual(projects.history(p, project.id)[0].details.evidence,
      [{ project: project.id, path: 'Studio.md', version: note.version }]);
  } finally { store.close(); await new Promise(resolve => provider.close(resolve)); await rm(root, { force: true, recursive: true }); }
});
