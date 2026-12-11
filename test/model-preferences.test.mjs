import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { createPiRuntime } from '../src/pi-runtime.mjs';

test('named plans route each profile and workload independently, with unavailable selections failing closed', async () => {
  const territory = await mkdtemp(join(tmpdir(), 'tamanitomo-models-'));
  const requests = [];
  const server = createServer(async (req, res) => {
    const buffers = [];
    for await (const chunk of req) buffers.push(chunk);
    const input = JSON.parse(Buffer.concat(buffers));
    requests.push({ path: req.url, model: input.model, bearer: req.headers.authorization });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, finish_reason] of [[{ role: 'assistant', content: 'Fixture reply' }, null], [{}, 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'models-fixture', model: input.model, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const root = 'http://127.0.0.1:' + server.address().port;
  const store = new Store(':memory:');
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' });
    const q = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Reader' });
    const runtime = await createPiRuntime({ directory: territory, store, routePlans: {
      default: [{ baseUrl: root + '/fast/v1', model: 'quick', apiKey: 'fixture-fast' }],
      hosted: [{ baseUrl: 'https://never-send.example/v1', model: 'outside', apiKey: 'fixture-outside' }],
      deeper: [
        { baseUrl: root + '/deeper/v1', model: 'thorough', apiKey: 'fixture-thorough' },
        { baseUrl: 'https://never-send.example/v1', model: 'blocked', apiKey: 'fixture-blocked' },
      ],
    } });
    assert.deepEqual(runtime.preferences.read(p.id).selected, { chat: 'default', background: 'default', private: null });
    runtime.preferences.configure(p.id, { chat: 'default', background: 'deeper' });
    runtime.preferences.configure(q.id, { chat: 'deeper', background: 'default' });
    assert.equal(runtime.preferences.read(p.id).plans.find(row => row.id === 'deeper').fallbacks, 0);
    assert.ok(!JSON.stringify(runtime.preferences.read(p.id)).includes('fixture-thorough'));
    for (const profile of [p, q]) {
      const conversation = store.addConversation(profile.id, {});
      const { operation } = store.accept(profile.id, conversation.id, { key: 'first', text: 'Hello' });
      await runtime.run({ id: operation.id, emit() {}, signal: new AbortController().signal });
      await runtime.journal({ profile, day: '2026-03-19', evidence: [] });
    }
    assert.deepEqual(requests.map(row => row.path), [
      '/fast/v1/chat/completions', '/deeper/v1/chat/completions', '/deeper/v1/chat/completions', '/fast/v1/chat/completions',
    ]);
    assert.deepEqual(requests.map(row => row.bearer), [
      'Bearer fixture-fast', 'Bearer fixture-thorough', 'Bearer fixture-thorough', 'Bearer fixture-fast',
    ]);
    store.run('UPDATE model_preferences SET background=? WHERE profile=?', 'removed', p.id);
    await assert.rejects(runtime.journal({ profile: p, day: '2026-03-20', evidence: [] }), /plan is unavailable/);
    assert.equal(requests.length, 4);
    runtime.preferences.configure(p.id, { chat: 'hosted', background: 'default' });
    assert.equal(runtime.preferences.read(p.id).privateAvailable, false);
    await assert.rejects(runtime.offRecord({ profile: p, current: 'Private fixture', history: [] }), /loopback-only/);
    assert.throws(() => runtime.preferences.configure(p.id, { chat: 'hosted', background: 'default', private: 'hosted' }), /loopback-only/);
    runtime.preferences.configure(p.id, { chat: 'hosted', background: 'default', private: 'deeper' });
    assert.equal(await runtime.offRecord({ profile: p, current: 'Private fixture', history: [] }), 'Fixture reply');
    assert.equal(requests.at(-1).path, '/deeper/v1/chat/completions');
    runtime.preferences.configureJob(p.id, 'daily', 'deeper');
    await runtime.journal({ profile: p, day: '2026-03-19', evidence: [] });
    assert.equal(requests.at(-1).path, '/deeper/v1/chat/completions');
    await runtime.journal({ profile: q, day: '2026-03-19', evidence: [] });
    assert.equal(requests.at(-1).path, '/fast/v1/chat/completions');
    assert.throws(() => runtime.preferences.configureJob(p.id, 'dispatch', 'deeper'), /does not use/);
    runtime.preferences.configureJob(p.id, 'daily', null);
    await runtime.journal({ profile: p, day: '2026-03-20', evidence: [] });
    assert.equal(requests.at(-1).path, '/fast/v1/chat/completions');
  } finally { store.close(); await new Promise(resolve => server.close(resolve)); await rm(territory, { recursive: true, force: true }); }
});
