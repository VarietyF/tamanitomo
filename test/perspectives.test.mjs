import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createPiRuntime } from '../src/pi-runtime.mjs';
import { Store } from '../src/store.mjs';
import { Journal } from '../src/journal.mjs';
import { Presence } from '../src/presence.mjs';
import { Reflections } from '../src/reflections.mjs';
import { Perspectives } from '../src/perspectives.mjs';

test('weekly reflection records sourced perspectives with revision history and retractable support', async () => {
  let now = Date.parse('2026-03-22T21:40:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' });
    const another = store.addProfile({ name: 'Oak', owner: 'Jo', persona: 'Reader' });
    const thread = store.addConversation(profile.id, {});
    function say(key, message) {
      const { operation } = store.accept(profile.id, thread.id, { key, text: message });
      store.finish(operation.id, 'completed', { reply: 'Noted.' });
    }
    new Presence(store);
    new Journal(store);
    const perspectives = new Perspectives(store);
    let fail = true;
    const reflections = new Reflections(store, async ({ development, quotes }) => {
      const sourceIds = [quotes.at(-1).id];
      const saved = development.current[0];
      const draft = { subject: 'Garden shelter', position: saved ? 'Shade can help plants through heat.' : 'Watch how the shade falls.',
        uncertainty: 'provisional', reasons: ['Shelter changes through the day.'],
        interpretation: 'I am forming a view of planting conditions.', sourceIds,
        ...(saved ? { id: saved.id, prior: saved.revision, reason: 'New experience with heat.', change: 'nuance' } : {}) };
      assert.throws(() => development.propose({ ...draft, sourceIds: ['made-up'] }), /only source IDs/);
      if (saved) assert.throws(() => development.propose({ ...draft, prior: 'outdated' }), /exact current revision/);
      assert.equal(development.propose(draft).status, 'proposed');
      if (fail) throw new Error('model interrupted');
      return 'I considered what shade means for the garden.';
    }, perspectives);
    say('one', 'The garden stayed damp in the shade near the fence.');
    const tick = () => reflections.run('weekly', { profile: profile.id, occurrence: now, zone: 'UTC' });
    await assert.rejects(tick(), /interrupted/);
    assert.deepEqual(perspectives.current(profile.id), []);
    assert.deepEqual(reflections.list(profile.id), []);
    fail = false;
    assert.equal((await tick()).state, 'completed');
    const [first] = perspectives.current(profile.id);
    assert.equal(first.subject, 'Garden shelter');
    assert.equal(perspectives.context(profile.id, 'garden shade').length, 1);
    const [previous] = perspectives.history(profile.id, first.id);
    const [encounter] = previous.encounters;
    assert.equal(encounter.kind, 'human_words');
    assert.equal(encounter.excerpt, 'The garden stayed damp in the shade near the fence.');
    assert.throws(() => perspectives.markSupport(another.id, encounter.id, 'corrected', 'Profile mismatch.'), /not found/);
    perspectives.markSupport(profile.id, encounter.id, 'corrected', 'Different fence.');
    assert.deepEqual(perspectives.context(profile.id, 'garden shade'), []);
    now += 7 * 86400000;
    say('two', 'In the heat, plants near the shade survived without wilting.');
    await tick();
    const [second] = perspectives.current(profile.id);
    assert.equal(second.change, 'nuance');
    assert.equal(second.supported, true);
    assert.equal(perspectives.history(profile.id, first.id)[0].prior, first.revision);
    assert.equal(perspectives.history(profile.id, first.id)[1].encounters[0].support, 'corrected');
  } finally { store.close(); }
});

test('Pi proposes a revision during weekly reflection and the completed reflection owns its receipt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'perspective-model-'));
  const now = Date.parse('2026-03-22T21:40:00Z');
  const store = new Store(':memory:', () => now);
  const requests = [];
  const provider = createServer(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    const input = JSON.parse(Buffer.concat(bytes));
    requests.push(input);
    let delta, stop;
    if (requests.length === 1) {
      const current = input.messages.at(-1).content;
      const prompt = JSON.parse(typeof current === 'string' ? current : current[0].text);
      const proposal = { subject: 'Garden shelter', position: 'Watch the shade first.',
        interpretation: 'The growing conditions could depend on the fence.', uncertainty: 'uncertain',
        reasons: ['The owner reported damp soil near it.'], sourceIds: [prompt.development.sources[0].id] };
      delta = { role: 'assistant', tool_calls: [{ index: 0, id: 'revision', type: 'function',
        function: { name: 'propose_perspective', arguments: JSON.stringify(proposal) } }] };
      stop = 'tool_calls';
    } else {
      delta = { role: 'assistant', content: 'I thought about the shade near the fence.' };
      stop = 'stop';
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [part, finish_reason] of [[delta, null], [{}, stop]]) {
      res.write('data: ' + JSON.stringify({ id: 'fixture', model: input.model,
        choices: [{ index: 0, delta: part, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  try {
    const p = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' });
    const conversation = store.addConversation(p.id, {});
    const { operation } = store.accept(p.id, conversation.id, { key: 'one', text: 'The soil near the fence stayed damp.' });
    store.finish(operation.id, 'completed', { reply: 'Noted.' });
    new Presence(store);
    new Journal(store);
    const perspectives = new Perspectives(store);
    const runtime = await createPiRuntime({ directory: root, store, perspectives,
      baseUrl: 'http://127.0.0.1:' + provider.address().port + '/v1', model: 'perspective-fixture' });
    const reflections = new Reflections(store, runtime.reflect, perspectives);
    assert.equal((await reflections.run('weekly', { profile: p.id, occurrence: now, zone: 'UTC' })).state, 'completed');
    assert.deepEqual(requests[0].tools.map(tool => tool.function.name), ['propose_perspective']);
    assert.match(JSON.stringify(requests[1].messages.at(-1)), /proposed/);
    const [record] = reflections.list(p.id);
    const [view] = perspectives.current(p.id);
    const [audit] = perspectives.history(p.id, view.id);
    assert.equal(audit.reflection, record.id);
    assert.equal(audit.encounters[0].excerpt, 'The soil near the fence stayed damp.');
  } finally { store.close(); await new Promise(resolve => provider.close(resolve)); await rm(root, { force: true, recursive: true }); }
});
