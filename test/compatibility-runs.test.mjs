import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { createService } from '../src/service.mjs';
import { createPiRuntime } from '../src/pi-runtime.mjs';

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}

function readEvents(text) {
  return text.trim().split('\n\n').filter(frame => frame.startsWith('id: ')).map(frame => {
    const [id, data] = frame.split('\n');
    const event = JSON.parse(data.slice(6));
    assert.equal(event.seq, Number(id.slice(4)));
    assert.ok(event.timestamp > 0);
    return event;
  });
}

test('durable Runs API streams Pi tool progress, resumes from a cursor, and stops a live turn', { timeout: 10000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tamanitomo-runs-'));
  const database = join(directory, 'companion.sqlite');
  const heldProvider = Promise.withResolvers();
  const steeringReady = Promise.withResolvers();
  const releaseSteering = Promise.withResolvers();
  const providerRequests = [];
  const provider = createServer(async (req, res) => {
    const pieces = [];
    for await (const piece of req) pieces.push(piece);
    const input = JSON.parse(Buffer.concat(pieces));
    const continuation = input.messages.at(-1).role === 'tool';
    const owner = JSON.stringify(input.messages.findLast(message => message.role === 'user')?.content);
    providerRequests.push(input);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (owner?.includes('Pause here')) {
      res.flushHeaders();
      heldProvider.resolve();
      return;
    }
    const awaitingGuidance = owner?.includes('Adjust this turn');
    const appliedGuidance = owner?.includes('Use rosemary instead');
    if (awaitingGuidance) {
      res.flushHeaders();
      steeringReady.resolve();
      await releaseSteering.promise;
    }
    const replying = continuation || appliedGuidance;
    const delta = replying
      ? { role: 'assistant', content: appliedGuidance ? 'Using rosemary.' : 'Saved the thyme reminder.' }
      : { role: 'assistant', tool_calls: [{ index: 0, id: 'tool-thyme', type: 'function', function: awaitingGuidance
        ? { name: 'recall_transcript', arguments: JSON.stringify({ query: 'water thyme' }) }
        : { name: 'record_commitment', arguments: JSON.stringify({ summary: 'Water thyme' }) } }] };
    for (const [part, finish_reason] of [[delta, null], [{}, replying ? 'stop' : 'tool_calls']]) {
      res.write('data: ' + JSON.stringify({ id: 'loopback-run', model: input.model,
        choices: [{ index: 0, delta: part, finish_reason }],
        ...(finish_reason ? { usage: { prompt_tokens: 40, completion_tokens: 4, total_tokens: 44 } } : {}),
      }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  const providerUrl = await listen(provider);
  let service, store, origin;
  async function boot() {
    store = new Store(database);
    const runtime = await createPiRuntime({ directory, store, baseUrl: providerUrl + '/v1', model: 'vision-fixture' });
    service = createService({ store, runtime, token: 'test-token', log: { error() {} } });
    origin = await listen(service.server);
  }
  async function api(path, payload, headers = {}) {
    return fetch(origin + '/v1/runs' + path, { method: payload === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json', ...headers },
      body: payload === undefined ? undefined : JSON.stringify(payload) });
  }
  try {
    await boot();
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const foreign = store.addProfile({ name: 'Oak', owner: 'Lee', persona: 'Reader' }).id;
    const input = { model: profile, input: 'Record a reminder to water thyme.' };
    assert.equal((await api('', input, { 'Idempotency-Key': 'with space' })).status, 400);
    const idempotency = { 'Idempotency-Key': 'run-thyme', 'X-Hermes-Session-Key': 'thyme-chat' };
    const accepted = await Promise.all([api('', input, idempotency), api('', { input: input.input, model: profile }, idempotency)]);
    assert.ok(accepted.every(row => row.status === 202));
    const admissions = await Promise.all(accepted.map(row => row.json()));
    const receipt = admissions.find(row => !row.replayed);
    assert.deepEqual(receipt, { run_id: admissions[0].run_id, status: 'started', replayed: false });
    assert.equal(accepted[admissions.findIndex(row => row.replayed)].headers.get('idempotency-replayed'), 'true');
    const id = '/' + receipt.run_id;
    const conversation = accepted[0].headers.get('x-tamanitomo-conversation');
    assert.equal((await api('', { ...input, input: 'Change the original request.' }, idempotency)).status, 409);
    assert.equal((await api(id, undefined, { Authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await api(id + '?model=' + foreign)).status, 404);
    assert.equal((await api(id + '/events?last_seq=bad')).status, 400);

    const events = readEvents(await (await api(id + '/events')).text());
    assert.deepEqual(events.map(event => event.event), [
      'run.queued', 'run.running', 'tool.started', 'tool.completed', 'message.delta', 'run.completed',
    ]);
    assert.equal(events[2].tool, 'record_commitment');
    assert.equal(events[3].error, false);
    assert.ok(!JSON.stringify(events[2]).includes('Water thyme'));
    assert.equal(events[4].delta, 'Saved the thyme reminder.');
    assert.equal(events[5].output, 'Saved the thyme reminder.');
    assert.equal(events[5].usage.total_tokens, 88);
    assert.deepEqual(readEvents(await (await api(id + '/events', undefined, { 'Last-Event-ID': String(events[3].seq) })).text()),
      events.slice(4));
    assert.equal(store.commitments(profile).length, 1);
    const status = await (await api(id)).json();
    assert.equal(status.object, 'hermes.run');
    assert.equal(status.status, 'completed');
    assert.equal(status.session_id, conversation);

    assert.equal(accepted[0].headers.get('x-hermes-session-key'), 'thyme-chat');
    assert.equal((await api('', input, { ...idempotency, 'X-Hermes-Session-Key': 'renamed-chat' })).status, 409);
    const stopInput = { model: profile, input: 'Pause here.', session_id: conversation };
    const stopRun = await (await api('', stopInput, { 'Idempotency-Key': 'stop-run' })).json();
    await heldProvider.promise;
    const pending = 'Use marjoram instead.';
    assert.equal((await api('/' + stopRun.run_id + '/steer', { input: pending })).status, 200);
    const awaitingStop = api('/' + stopRun.run_id + '/events');
    const stop = await (await api('/' + stopRun.run_id + '/stop', {})).json();
    assert.equal(stop.status, 'stopping');
    const stopped = readEvents(await (await awaitingStop).text());
    assert.ok(stopped.some(event => event.event === 'run.stopping'));
    assert.equal(stopped.at(-1).event, 'run.cancelled');
    assert.equal(stopped.at(-1).pending_steer, pending);
    assert.ok(!stopped.some(event => event.event === 'run.steer.applied'));
    assert.equal(providerRequests.length, 3);

    await service.stop();
    store.close();
    service = store = undefined;
    await boot();
    const retry = await (await api('', input, idempotency)).json();
    assert.deepEqual(retry, { run_id: receipt.run_id, status: 'completed', replayed: true });
    assert.deepEqual(await (await api(id)).json(), status);
    assert.deepEqual(readEvents(await (await api(id + '/events?last_seq=' + events[3].seq)).text()), events.slice(4));
    assert.equal(providerRequests.length, 3);
    assert.deepEqual(store.messages(profile, conversation).map(row => row.content),
      [input.input, 'Saved the thyme reminder.', stopInput.input]);

    const continued = await api('', { model: profile, input: 'Record a reminder for tomorrow.' },
      { 'Idempotency-Key': 'next-day', 'X-Hermes-Session-Key': 'thyme-chat' });
    assert.equal(continued.headers.get('x-tamanitomo-conversation'), conversation);
    const continuedId = '/' + (await continued.json()).run_id;
    const continuation = readEvents(await (await api(continuedId + '/events')).text());
    assert.equal(continuation.at(-1).event, 'run.completed');
    assert.match(JSON.stringify(providerRequests[3].messages), /Record a reminder to water thyme/);

    const steered = await api('', { model: profile, input: 'Adjust this turn.', session_id: conversation });
    const steerTarget = '/' + (await steered.json()).run_id;
    await steeringReady.promise;
    const steerHeaders = { 'Idempotency-Key': 'rosemary' };
    const acceptedSteer = await api(steerTarget + '/steer', { input: 'Use rosemary instead.' }, steerHeaders);
    assert.equal(acceptedSteer.status, 200);
    const steer = await acceptedSteer.json();
    assert.equal(steer.object, 'hermes.run.steer');
    assert.equal(steer.accepted, true);
    const steeredAgain = await api(steerTarget + '/steer', { text: 'Use rosemary instead.' }, steerHeaders);
    assert.equal(steeredAgain.headers.get('idempotency-replayed'), 'true');
    assert.deepEqual(await steeredAgain.json(), steer);
    assert.equal((await api(steerTarget + '/steer', { message: 'A different request.' }, steerHeaders)).status, 409);
    assert.equal((await api(steerTarget + '/steer?model=' + foreign, { input: 'No access.' })).status, 404);
    releaseSteering.resolve();

    const steerEvents = readEvents(await (await api(steerTarget + '/events')).text());
    assert.equal(steerEvents.filter(event => event.event === 'run.steered').length, 1);
    const applied = steerEvents.filter(event => event.event === 'run.steer.applied');
    assert.equal(applied.length, 1);
    assert.equal(applied[0].steer_id, steer.steer_id);
    assert.equal(steerEvents.at(-1).output, 'Using rosemary.');
    assert.equal(steerEvents.at(-1).pending_steer, undefined);
    const nextRequest = providerRequests[6].messages;
    assert.equal(nextRequest.filter(item => JSON.stringify(item.content).includes('Use rosemary instead.')).length, 1);
    assert.equal(nextRequest.at(-1).role, 'user');
    assert.ok(nextRequest.some(item => item.role === 'user' && JSON.stringify(item.content).includes('Adjust this turn.')));
    assert.ok(nextRequest.some(item => item.role === 'tool'));
    assert.equal((await api(steerTarget + '/steer', { input: 'Too late.' })).status, 409);

    const afterSteer = await api('', { model: profile, input: 'What follows?', session_id: conversation });
    await (await api('/' + (await afterSteer.json()).run_id + '/events')).text();
    const restored = providerRequests[7].messages;
    assert.match(JSON.stringify(restored), /Use rosemary instead/);
    assert.doesNotMatch(JSON.stringify(restored), /Use marjoram instead/);
    const workspace = await fetch(origin + '/api/profiles/' + profile + '/conversations/' + conversation + '/messages',
      { headers: { Authorization: 'Bearer test-token' } });
    const transcript = await workspace.json();
    assert.equal(transcript.find(row => row.content === 'Pause here.').guidance[0].applied, null);
    const ownerTurn = transcript.find(row => row.content === 'Adjust this turn.');
    assert.equal(ownerTurn.guidance[0].content, 'Use rosemary instead.');
    assert.ok(ownerTurn.guidance[0].applied > 0);
    assert.deepEqual(store.searchOwnerMessages(profile, 'Use rosemary'), []);
    assert.deepEqual(store.searchOwnerMessages(profile, 'Use marjoram'), []);
  } finally {
    releaseSteering.resolve();
    if (service) await service.stop();
    store?.close();
    provider.closeAllConnections();
    await new Promise(resolve => provider.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
