import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { createService } from '../src/service.mjs';

test('OpenAI-compatible chat streams and resumes a companion conversation without replaying native turns', async () => {
  const store = new Store(':memory:');
  const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
  const other = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Reader' }).id;
  const seen = [];
  const runtime = {
    async run({ id, emit }) {
      const turn = store.turnInput(id);
      seen.push(turn.input);
      emit('delta', { text: 'Reply ' });
      emit('delta', { text: turn.input });
      emit('timing', { reportedUsage: 1, input: 10, output: 4, cacheRead: 2, cacheWrite: 0 });
      return 'Reply ' + turn.input;
    },
  };
  const service = createService({ store, runtime, token: 'test-token', log: { error() {} } });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + service.server.address().port;
  const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };
  const create = (model, messages, key, extra = {}, extraHeaders = {}) => fetch(origin + '/v1/chat/completions', {
    method: 'POST', headers: { ...headers, 'Idempotency-Key': key, ...extraHeaders },
    body: JSON.stringify({ model, messages, ...extra }),
  });
  const user = content => ({ role: 'user', content });
  const assistant = content => ({ role: 'assistant', content });
  try {
    const unauthorized = await fetch(origin + '/v1/models');
    assert.equal(unauthorized.status, 401);
    assert.equal((await unauthorized.json()).error.code, 'invalid_api_key');
    const models = await (await fetch(origin + '/v1/models', { headers })).json();
    assert.deepEqual(new Set(models.data.map(row => row.id)), new Set([profile, other]));
    const one = await create(profile, [user('one')], 'one');
    assert.equal(one.status, 200);
    const conversation = one.headers.get('x-tamanitomo-conversation');
    const first = await one.json();
    assert.equal(first.choices[0].message.content, 'Reply one');
    assert.equal(first.usage.total_tokens, 16);

    const history = [user('one'), assistant('Reply one'), user('two')];
    const two = await create(profile, history, 'two', { stream: true, stream_options: { include_usage: true } });
    assert.equal(two.headers.get('x-tamanitomo-conversation'), conversation);
    assert.match(two.headers.get('content-type'), /event-stream/);
    const events = (await two.text()).trim().split('\n\n').map(line => line.slice(6));
    assert.equal(events.pop(), '[DONE]');
    const chunks = events.map(JSON.parse);
    assert.equal(chunks.flatMap(row => row.choices.map(choice => choice.delta.content ?? '')).join(''), 'Reply two');
    assert.equal(chunks.at(-1).usage.prompt_tokens_details.cached_tokens, 2);
    assert.equal(chunks.at(-2).choices[0].finish_reason, 'stop');
    const repeated = await create(profile, history, 'two');
    assert.equal((await repeated.json()).id, chunks[0].id);
    assert.deepEqual(seen, ['one', 'two']);

    const conflict = await create(profile, [user('made up history'), user('x')], 'different');
    assert.equal(conflict.status, 409);
    const otherScope = await create(other, [user('x')], 'new', {}, { 'X-Tamanitomo-Conversation': conversation });
    assert.equal(otherScope.status, 404);
    assert.deepEqual(store.conversations(profile).map(row => row.channel), ['openai']);
    assert.equal(store.messages(profile, conversation).length, 4);

    const responses = input => fetch(origin + '/v1/responses', {
      method: 'POST', headers, body: JSON.stringify({ model: profile, ...input }),
    });
    const firstResponse = await responses({ input: 'three' });
    assert.equal(firstResponse.status, 200);
    const sent = await firstResponse.json();
    assert.equal(sent.output[0].content[0].text, 'Reply three');
    const streamResponse = await responses({ input: 'four', previous_response_id: sent.id, stream: true });
    assert.equal(streamResponse.headers.get('x-tamanitomo-conversation'), conversation);
    const responseEvents = (await streamResponse.text()).trim().split('\n\n').map(frame => frame.split('\n'));
    const parsed = responseEvents.map(([named, data]) => {
      const row = JSON.parse(data.slice(6));
      assert.equal(named, 'event: ' + row.type);
      return row;
    });
    assert.equal(parsed.filter(row => row.type === 'response.output_text.delta').map(row => row.delta).join(''), 'Reply four');
    assert.equal(parsed.at(-1).type, 'response.completed');
    assert.equal(parsed.at(-1).response.previous_response_id, sent.id);
    assert.equal(parsed.at(-1).response.usage.total_tokens, 16);
    const isolated = await responses({ input: 'other', model: other, previous_response_id: sent.id });
    assert.equal(isolated.status, 404);
  } finally { await service.stop(); store.close(); }
});
