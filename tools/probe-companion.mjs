import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { chatTextBudget } from '../src/context.mjs';
import { OpenLoops } from '../src/open-loops.mjs';
import { createPiRuntime } from '../src/pi-runtime.mjs';
import { createService } from '../src/service.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

function percentile(values, ratio) {
  return values.toSorted((a, b) => a - b)[Math.ceil(values.length * ratio) - 1];
}

const expectedTools = new Set([7, 24, 41]);
let current;
const reply = 'A grounded response from the loopback fixture. '.repeat(5).trim();
const provider = createServer(async (req, res) => {
  const buffers = [];
  for await (const chunk of req) buffers.push(chunk);
  const bytes = Buffer.concat(buffers);
  const input = JSON.parse(bytes);
  const isContinuation = input.messages.at(-1).role === 'tool';
  const sample = current;
  const tool = expectedTools.has(sample.turn) && !isContinuation;
  sample.requests.push(bytes.length);
  sample.firstProviderMs ??= performance.now() - sample.started;
  if (isContinuation) sample.receipt = JSON.stringify(input.messages.at(-1).content);
  const delta = tool
    ? { role: 'assistant', tool_calls: [{ index: 0, id: 'tool-' + sample.turn, type: 'function',
      function: { name: 'record_commitment', arguments: JSON.stringify({ summary: 'Water basil ' + sample.turn }) } }] }
    : { role: 'assistant', content: reply };
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const [part, finish_reason] of [[delta, null], [{}, tool ? 'tool_calls' : 'stop']]) {
    res.write('data: ' + JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', created: 1, model: input.model,
      choices: [{ index: 0, delta: part, finish_reason }],
    }) + '\n\n');
  }
  res.end('data: [DONE]\n\n');
});
const directory = await mkdtemp(join(tmpdir(), 'tamanitomo-host-probe-'));
const store = new Store(join(directory, 'companion.sqlite'));
let app;
try {
  const upstream = await listen(provider);
  const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'A practical and curious garden companion.' }).id;
  const conversation = store.addConversation(profile, {}).id;
  const loops = new OpenLoops(store);
  const token = 'loopback-test-only';
  loops.add(profile, { key: 'pot', title: 'Basil', detail: 'Keep an eye on the pot.',
    gentleUse: 'Bring this up when the owner asks about basil.' });
  const runtime = await createPiRuntime({ directory, store, loops, baseUrl: upstream + '/v1', model: 'loopback-fixture' });
  app = createService({ store, runtime, loops, token });
  const origin = await listen(app.server);
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const path = '/api/profiles/' + profile;
  const scope = path + '/conversations/' + conversation;
  const samples = [];
  for (let turn = 1; turn <= 50; turn++) {
    current = { turn, requests: [], started: performance.now() };
    const accepted = await fetch(origin + scope + '/turns', {
      method: 'POST', headers, body: JSON.stringify({ key: 'turn-' + turn,
        text: 'Turn ' + turn + ' ' + 'The owner provides routine details about a basil plant. '.repeat(6).trim() }),
    });
    assert.equal(accepted.status, 202);
    const operation = await accepted.json();
    const out = await fetch(origin + path + '/operations/' + operation.id + '/events', { headers });
    assert.equal(out.status, 200);
    const events = await out.text();
    assert.match(events, /event: completed/);
    const result = Date.now();
    const timing = store.turnTiming(profile, conversation)[0];
    const native = store.operation(profile, operation.id);
    assert.ok(timing.firstTextMs !== null && timing.durationMs >= timing.firstTextMs);
    assert.equal(current.requests.length, expectedTools.has(turn) ? 2 : 1);
    assert.equal(timing.checkedTextRequests, current.requests.length);
    assert.ok(timing.largestTextRequestUnits <= chatTextBudget);
    if (expectedTools.has(turn)) assert.match(current.receipt, /committed/);
    current.native = timing;
    current.streamSettleMs = performance.now() - current.started;
    assert.ok(native.ended <= result);
    samples.push(current);
  }
  const ordinary = samples.slice(1).filter(sample => !expectedTools.has(sample.turn));
  const steady = ordinary.slice(-10);
  const maximum = Math.max(...samples.flatMap(sample => sample.requests));
  assert.ok(maximum < 10000);
  assert.equal(steady[0].requests[0], steady.at(-1).requests[0]);
  assert.equal(store.commitments(profile).length, expectedTools.size);
  assert.equal(store.messages(profile, conversation).length, 100);
  console.log(JSON.stringify({
    node: process.version, os: process.platform, architecture: process.arch, turns: samples.length,
    providerRequests: samples.reduce((sum, sample) => sum + sample.requests.length, 0), toolReceipts: expectedTools.size,
    estimatedTextBudget: chatTextBudget,
    largestEstimatedTextUnits: Math.max(...samples.map(sample => sample.native.largestTextRequestUnits)),
    firstRequestBytes: samples[0].requests[0], lastRequestBytes: samples.at(-1).requests[0], largestRequestBytes: maximum,
    warmP95MsToProvider: percentile(ordinary.map(sample => sample.firstProviderMs), 0.95),
    warmP95MsToFirstText: percentile(ordinary.map(sample => sample.native.firstTextMs), 0.95),
    warmP95MsToRuntimeCompletion: percentile(ordinary.map(sample => sample.native.durationMs), 0.95),
    warmP95MsToSseEnd: percentile(ordinary.map(sample => sample.streamSettleMs), 0.95),
    caveat: 'Scripted loopback model, no network or production inference, native HTTP ingress and SQLite persisted turns.',
  }, null, 2));
} finally {
  if (app) await app.stop();
  if (provider.listening) await new Promise(resolve => provider.close(resolve));
  store.close();
  await rm(directory, { recursive: true, force: true });
}
