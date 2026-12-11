import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { createService } from '../src/service.mjs';
import { createPiRuntime } from '../src/pi-runtime.mjs';
import { OpenLoops } from '../src/open-loops.mjs';
import { createVault } from '../src/vault.mjs';
import { chatTextBudget, projectChatRequest, projectHistory } from '../src/context.mjs';

const listen = async server => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
};

test('a fresh Pi companion streams, commits a typed tool, resumes from history and isolates profiles', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tamanitomo-app-'));
  const db = join(dir, 'companion.sqlite');
  const requests = [];
  const endpoints = [];
  const provider = createServer(async (req, res) => {
    const buffers = [];
    for await (const chunk of req) buffers.push(chunk);
    const input = JSON.parse(Buffer.concat(buffers));
    requests.push(input);
    endpoints.push({ url: req.url, auth: req.headers.authorization });
    if (requests.length === 2) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Fixture temporarily unavailable', type: 'server_error' } }));
      return;
    }
    const first = requests.length === 1;
    const duplicate = requests.length === 3;
    const searchNote = input.messages.at(-1).role === 'user' &&
      JSON.stringify(input.messages.at(-1).content).includes('Fetch the kitchen note');
    const ownerLoop = input.messages.at(-1).role === 'user' && JSON.stringify(input.messages.at(-1).content).includes('Remember to ask about my kiln');
    const recall = input.messages.at(-1).role === 'user' &&
      JSON.stringify(input.messages.at(-1).content).includes('Look up the basil commitment');
    const wantsTool = first || duplicate || searchNote || ownerLoop || recall;
    const delta = first || duplicate
      ? { role: 'assistant', tool_calls: [{ index: 0, id: duplicate ? 'regenerated-tool-id' : 'tool-fixture', type: 'function',
        function: { name: 'record_commitment', arguments: JSON.stringify({ summary: 'Water basil' }) } }] }
      : searchNote ? { role: 'assistant', tool_calls: [{ index: 0, id: 'tool-note', type: 'function',
        function: { name: 'read_shared_note', arguments: JSON.stringify({ path: 'kitchen.md' }) } }] }
      : ownerLoop ? { role: 'assistant', tool_calls: [{ index: 0, id: 'tool-loop', type: 'function',
        function: { name: 'record_open_loop', arguments: JSON.stringify({ title: 'The kiln', quote: 'ask about my kiln',
          gentleUse: 'Ask when the owner brings up pottery.' }) } }] }
      : recall ? { role: 'assistant', tool_calls: [{ index: 0, id: 'tool-recall', type: 'function',
        function: { name: 'recall_transcript', arguments: JSON.stringify({ query: 'basil commitment' }) } }] }
      : { role: 'assistant', content: 'Fixture reply.' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [part, finish_reason] of [[delta, null], [{}, wantsTool ? 'tool_calls' : 'stop']]) {
      res.write('data: ' + JSON.stringify({
        id: 'reply', object: 'chat.completion.chunk', created: 1, model: input.model,
        choices: [{ index: 0, delta: part, finish_reason }],
        ...(finish_reason ? { usage: { prompt_tokens: 80, completion_tokens: 12, total_tokens: 92 } } : {}),
      }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  const providerUrl = await listen(provider);
  let service, store, origin, vault;
  async function boot() {
    store = new Store(db);
    vault = createVault(dir, store);
    const loops = new OpenLoops(store);
    const runtime = await createPiRuntime({ directory: dir, store, vault, loops, routes: [
      { baseUrl: providerUrl + '/primary/v1', model: 'fixture', apiKey: 'fixture-primary' },
      { baseUrl: providerUrl + '/backup/v1', model: 'fixture', apiKey: 'fixture-backup' },
    ] });
    service = createService({ store, runtime, vault, loops, token: 'test-token', log: { error() {} } });
    origin = await listen(service.server);
  }
  async function api(path, body, expected = 200) {
    const response = await fetch(origin + '/api/profiles' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, expected);
    return response.headers.get('content-type').includes('event-stream') ? response.text() : response.json();
  }
  try {
    await boot();
    assert.equal((await fetch(origin + '/api/profiles')).status, 401);
    const p = await api('', { name: 'Lark', owner: 'Sam', persona: 'You enjoy gardening.' }, 201);
    const q = await api('', { name: 'Bramble', owner: 'Sam', persona: 'You enjoy reading.' }, 201);
    const c = await api('/' + p.id + '/conversations', { place: 'Kitchen' }, 201);
    const scope = '/' + p.id + '/conversations/' + c.id;
    const request = { key: 'first', text: 'Record a commitment to water basil.' };
    const turn = await api(scope + '/turns', request, 202);
    const op = '/' + p.id + '/operations/' + turn.id;
    const events = await api(op + '/events');
    assert.match(events, /event: delta/);
    assert.match(events, /event: completed/);
    assert.equal((await api(scope + '/turns', request, 202)).id, turn.id);
    await api(scope + '/turns', { ...request, text: 'Changed' }, 409);
    await api('/' + q.id + '/conversations/' + c.id + '/messages', undefined, 404);
    await api('/' + q.id + '/operations/' + turn.id + '/events', undefined, 404);
    const history = await api(scope + '/messages');
    assert.deepEqual(history.map(x => x.content), [request.text, 'Fixture reply.']);
    assert.equal((await api('/' + p.id + '/commitments'))[0].evidence, history[0].id);
    assert.deepEqual(await api('/' + q.id + '/commitments'), []);
    const originalReceipt = requests[2].messages.filter(message => message.role === 'tool').at(-1);
    const repeatedReceipt = requests[3].messages.filter(message => message.role === 'tool').at(-1);
    assert.match(originalReceipt.content, /committed/);
    assert.notEqual(repeatedReceipt.tool_call_id, originalReceipt.tool_call_id);
    assert.equal(repeatedReceipt.content, originalReceipt.content);
    assert.deepEqual(endpoints, [
      { url: '/primary/v1/chat/completions', auth: 'Bearer fixture-primary' },
      { url: '/primary/v1/chat/completions', auth: 'Bearer fixture-primary' },
      { url: '/backup/v1/chat/completions', auth: 'Bearer fixture-backup' },
      { url: '/backup/v1/chat/completions', auth: 'Bearer fixture-backup' },
    ]);
    const [fallbackTiming] = await api(scope + '/timing');
    assert.equal(fallbackTiming.checkedTextRequests, 4);
    assert.ok(fallbackTiming.largestTextRequestUnits <= chatTextBudget);
    await service.stop();
    store.close();
    service = store = undefined;
    await boot();
    const next = await api(scope + '/turns', { key: 'second', text: 'And what comes next?' }, 202);
    assert.match(await api('/' + p.id + '/operations/' + next.id + '/events'), /event: completed/);
    const last = requests.at(-1).messages;
    assert.ok(last.some(x => x.role === 'user' && JSON.stringify(x.content).includes(request.text)));
    assert.ok(last.some(x => x.role === 'assistant' && JSON.stringify(x.content).includes('Fixture reply.')));
    assert.equal((await api('/' + p.id + '/commitments')).length, 1);

    const note = await vault.write(p.id, 'kitchen.md', { version: null, content: 'Fixture note text about sourdough.' });
    await assert.rejects(vault.readShared(p.id, 'kitchen.md'), /No shared note/);
    const grant = await api('/' + p.id + '/vault/share?path=kitchen.md', { version: note.version, enabled: true });
    assert.equal(grant.shared, true);
    const noteTurn = await api(scope + '/turns', { key: 'note', text: 'Fetch the kitchen note' }, 202);
    assert.match(await api('/' + p.id + '/operations/' + noteTurn.id + '/events'), /event: completed/);
    assert.ok(requests.at(-2).tools.some(tool => tool.function.name === 'read_shared_note'));
    assert.match(JSON.stringify(requests.at(-1).messages.filter(message => message.role === 'tool')), /Fixture note text about sourdough/);
    const [measurement] = await api(scope + '/timing');
    assert.equal(measurement.replies, 2);
    assert.equal(measurement.input, 160);
    assert.equal(measurement.output, 24);
    assert.ok(measurement.durationMs >= measurement.firstTextMs);
    assert.deepEqual(measurement.tools.read_shared_note, { calls: 1, errors: 0 });
    assert.ok(!JSON.stringify(measurement).includes('sourdough'));
    await api('/' + q.id + '/conversations/' + c.id + '/timing', undefined, 404);
    await assert.rejects(vault.readShared(q.id, 'kitchen.md'), /No shared note/);
    await vault.write(p.id, 'kitchen.md', { version: note.version, content: 'Private updated version.' });
    assert.equal(vault.hasShared(p.id), false);
    const loopTurn = await api(scope + '/turns', { key: 'loop', text: 'Remember to ask about my kiln' }, 202);
    assert.match(await api('/' + p.id + '/operations/' + loopTurn.id + '/events'), /event: completed/);
    const [saved] = await api('/' + p.id + '/loops');
    assert.equal(saved.quote, 'ask about my kiln');
    assert.deepEqual(await api('/' + q.id + '/loops'), []);
    const follow = await api(scope + '/turns', { key: 'follow', text: 'The kiln is ready now' }, 202);
    assert.match(await api('/' + p.id + '/operations/' + follow.id + '/events'), /event: completed/);
    assert.match(requests.at(-1).messages.find(message => message.role === 'system').content, /Relevant unfinished threads.*Ask when the owner/);
    const recallTurn = await api(scope + '/turns', { key: 'recall', text: 'Look up the basil commitment' }, 202);
    assert.match(await api('/' + p.id + '/operations/' + recallTurn.id + '/events'), /event: completed/);
    const recalled = JSON.stringify(requests.at(-1).messages.filter(message => message.role === 'tool'));
    assert.match(recalled, /Record a commitment to water basil/);
    assert.doesNotMatch(recalled, /Look up the basil commitment/);
    await assert.rejects(vault.readShared(p.id, 'kitchen.md'), /No shared note/);

    const sent = requests.length;
    const input = '界'.repeat(6500);
    const oversized = await api(scope + '/turns', { key: 'over-budget', text: input }, 202);
    const oversizedEvents = await api('/' + p.id + '/operations/' + oversized.id + '/events');
    assert.match(oversizedEvents, /event: failed/);
    assert.match(oversizedEvents, /exceeds the conversation text budget/);
    assert.equal(requests.length, sent);
    assert.equal((await api(scope + '/messages')).at(-1).content, input);
  } finally {
    if (service) await service.stop();
    store?.close();
    await new Promise(resolve => provider.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('restart records interrupted turns without losing input or replaying committed receipts', () => {
  const store = new Store(':memory:');
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' });
    const c = store.addConversation(p.id, {});
    const { operation } = store.accept(p.id, c.id, { key: 'one', text: 'First' });
    assert.equal(store.claim(operation.id), true);
    assert.throws(() => store.accept(p.id, c.id, { key: 'two', text: 'Second' }), /running turn/);
    const receipt = store.commit(operation.id, 'tool', 'Keep records');
    assert.deepEqual(store.commit(operation.id, 'tool', 'Keep records'), receipt);
    assert.deepEqual(store.commit(operation.id, 'regenerated-id', 'Keep records'), receipt);
    assert.throws(() => store.commit(operation.id, 'tool', 'Reused key'), /different commitment/);
    store.recover();
    assert.equal(store.operation(p.id, operation.id).state, 'interrupted');
    assert.deepEqual(store.messages(p.id, c.id).map(x => x.content), ['First']);
    assert.equal(store.commitments(p.id).length, 1);
    assert.equal(store.accept(p.id, c.id, { key: 'one', text: 'First' }).created, false);
    assert.equal(store.accept(p.id, c.id, { key: 'two', text: 'Second' }).created, true);
  } finally { store.close(); }
});

test('history projection retains a bounded tail of complete pairs', () => {
  const pair = { speaker: 'owner', content: 'é'.repeat(250) };
  const history = Array.from({ length: 60 }, (_, i) => ({ ...pair, speaker: i % 2 ? 'companion' : 'owner' }));
  assert.equal(projectHistory(history).length, 4);
  assert.equal(history.length, 60);
});

test('request projection drops whole history pairs and accounts for tools and their results', () => {
  const system = { role: 'system', content: 'Persona', toolsAdded: [{ name: 'lookup',
    description: 'S'.repeat(1000), parameters: { type: 'object' } }] };
  const old = [{ role: 'user', content: 'O'.repeat(900) }, { role: 'assistant', content: 'R'.repeat(900) }];
  const recent = [{ role: 'user', content: 'recent' }, { role: 'assistant', content: 'recent reply' }];
  const owner = { role: 'user', content: 'U'.repeat(11000) };
  const toolCall = { role: 'assistant', content: [{ type: 'toolCall', id: 'tool', name: 'lookup', arguments: {} }] };
  const result = { role: 'toolResult', toolCallId: 'tool', toolName: 'lookup',
    content: [{ type: 'text', text: '界'.repeat(1000) }] };
  const projected = projectChatRequest([system, ...old, ...recent, owner, toolCall, result]);
  assert.deepEqual(projected.messages, [system, ...recent, owner, toolCall, result]);
  assert.ok(projected.units <= chatTextBudget);
  result.content[0].text += '界'.repeat(600);
  assert.ok(projectChatRequest([system, owner, toolCall, result]).units > chatTextBudget);
  assert.equal(projectChatRequest([system, owner, toolCall, result]).messages, undefined);
});

test('memory cites a verbatim profile-owned message and supports supersession and forgetting', () => {
  const store = new Store(':memory:');
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' });
    const q = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Friendly' });
    const c = store.addConversation(p.id, {});
    const first = store.accept(p.id, c.id, { key: 'first', text: 'My favorite tea is mint.' }).operation;
    store.finish(first.id, 'completed', { reply: 'You also like coffee.' });
    let [owner, companion] = store.messages(p.id, c.id);
    assert.throws(() => store.remember({ profile: q.id, evidence: owner.id, statement: 'Tea', quote: 'mint' }), /not found/);
    assert.throws(() => store.remember({ profile: p.id, evidence: companion.id, statement: 'Coffee', quote: 'coffee' }), /not found/);
    assert.throws(() => store.remember({ profile: p.id, evidence: owner.id, statement: 'Coffee', quote: 'coffee' }), /verbatim/);
    const fact = store.remember({ profile: p.id, evidence: owner.id, statement: 'Sam likes mint tea', quote: 'favorite tea is mint' });
    const second = store.accept(p.id, c.id, { key: 'second', text: 'Actually I prefer jasmine tea.' }).operation;
    store.finish(second.id, 'completed');
    owner = store.messages(p.id, c.id).at(-1);
    const corrected = store.remember({ profile: p.id, evidence: owner.id, statement: 'Sam prefers jasmine tea', quote: 'I prefer jasmine tea', supersedes: fact.id });
    assert.deepEqual(store.facts(p.id).map(row => ({ ...row })), [corrected]);
    assert.deepEqual(store.searchOwnerMessages(p.id, 'tea').map(row => row.speaker), ['owner', 'owner']);
    assert.deepEqual(store.searchOwnerMessages(q.id, 'tea'), []);
    store.forget(p.id, corrected.id);
    assert.deepEqual(store.facts(p.id), []);
  } finally { store.close(); }
});

test('the first stream fragment is saved immediately and following fragments are batched before terminal state', async () => {
  const store = new Store(':memory:');
  const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
  const conversation = store.addConversation(profile, {}).id;
  const initial = 'First ';
  const tail = Array.from({ length: 60 }, (_, i) => String(i) + ' ');
  const full = initial + tail.join('');
  const runtime = {
    async run({ id, emit }) {
      emit('delta', { text: initial });
      assert.deepEqual(store.events(profile, id, 0).filter(event => event.kind === 'delta')
        .map(row => JSON.parse(row.data).text), [initial]);
      for (const text of tail) emit('delta', { text });
      emit('timing', {});
      return full;
    },
  };
  const service = createService({ store, runtime, token: 'test-token', log: { error() {} } });
  try {
    const origin = await listen(service.server);
    const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };
    const accepted = await fetch(origin + '/api/profiles/' + profile + '/conversations/' + conversation + '/turns', {
      method: 'POST', headers, body: JSON.stringify({ key: 'stream', text: 'Start a stream' }),
    });
    assert.equal(accepted.status, 202);
    const { id } = await accepted.json();
    const response = await fetch(origin + '/api/profiles/' + profile + '/operations/' + id + '/events', { headers });
    assert.equal(response.status, 200);
    await response.text();
    const events = store.events(profile, id, 0);
    assert.deepEqual(events.slice(-4).map(row => row.kind), ['delta', 'delta', 'timing', 'completed']);
    assert.equal(events.slice(-4, -2).map(row => JSON.parse(row.data).text).join(''), full);
    assert.equal(store.messages(profile, conversation).at(-1).content, full);
  } finally { await service.stop(); store.close(); }
});

test('a stream reconnect sees new events after its cursor through service notifications', async () => {
  const store = new Store(':memory:');
  const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
  const conversation = store.addConversation(profile, {}).id;
  const { promise: paused, resolve: release } = Promise.withResolvers();
  const runtime = {
    async run({ emit }) {
      emit('delta', { text: 'First ' });
      await paused;
      emit('delta', { text: 'second' });
      return 'First second';
    },
  };
  const service = createService({ store, runtime, token: 'test-token', log: { error() {} } });
  try {
    const origin = await listen(service.server);
    const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };
    const accepted = await fetch(origin + '/api/profiles/' + profile + '/conversations/' + conversation + '/turns', {
      method: 'POST', headers, body: JSON.stringify({ key: 'reconnect', text: 'Hello' }),
    });
    const { id } = await accepted.json();
    const url = origin + '/api/profiles/' + profile + '/operations/' + id + '/events';
    const initial = await fetch(url, { headers });
    const first = initial.body.pipeThrough(new TextDecoderStream()).getReader();
    let seen = '';
    while (!seen.includes('First ')) {
      const row = await first.read();
      assert.equal(row.done, false);
      seen += row.value;
    }
    const cursor = [...seen.matchAll(/id: (\d+)/g)].at(-1)[1];
    await first.cancel();
    const resumed = await fetch(url, { headers: { ...headers, 'Last-Event-ID': cursor } });
    release();
    const rest = await resumed.text();
    assert.doesNotMatch(rest, /First /);
    assert.match(rest, /second/);
    assert.match(rest, /event: completed/);
  } finally { release(); await service.stop(); store.close(); }
});
