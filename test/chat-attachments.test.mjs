import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { createPiRuntime } from '../src/pi-runtime.mjs';
import { createService } from '../src/service.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGOQj6r4DwADfgHxeJW9kAAAAABJRU5ErkJggg==', 'base64');
const raw = 'data:image/png;base64,' + png.toString('base64');

test('attachments survive a durable turn and reach vision Pi only on explicitly selected turns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tamanitomo-attachments-'));
  const requests = [];
  const provider = createServer(async (req, res) => {
    const bytes = [];
    for await (const chunk of req) bytes.push(chunk);
    const input = JSON.parse(Buffer.concat(bytes));
    requests.push({ path: req.url, input });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [delta, finish_reason] of [[{ role: 'assistant', content: 'Fixture reply.' }, null], [{}, 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'vision-fixture', model: input.model,
        choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  const store = new Store(':memory:');
  let service;
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  try {
    const rootModel = 'http://127.0.0.1:' + provider.address().port;
    const runtime = await createPiRuntime({ directory: root, store,
      routePlans: {
        default: [{ baseUrl: rootModel + '/vision/v1', model: 'fixture', vision: true }],
        text: [{ baseUrl: rootModel + '/text/v1', model: 'fixture', vision: false }],
        mixed: [{ baseUrl: rootModel + '/vision/v1', model: 'fixture', vision: true },
          { baseUrl: rootModel + '/text/v1', model: 'fixture' }],
      },
    });
    const a = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Gardener' }).id;
    const b = store.addProfile({ name: 'Oak', owner: 'Lee', persona: 'Reader' }).id;
    const conversation = store.addConversation(a, {}).id;
    const otherConversation = store.addConversation(b, {}).id;
    service = createService({ store, runtime, token: 'test-token', log: { error() {} } });
    await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
    const host = 'http://127.0.0.1:' + service.server.address().port;
    const authorization = { Authorization: 'Bearer test-token' };
    const api = (path, body, extraHeaders) => fetch(host + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { ...authorization, 'Content-Type': 'application/json', ...extraHeaders },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const scope = '/api/profiles/' + a;
    const other = '/api/profiles/' + b;
    const turns = scope + '/conversations/' + conversation + '/turns';
    const upload = (key, bytes) => fetch(host + scope + '/attachments?name=example.png', { method: 'POST',
      headers: { ...authorization, 'Idempotency-Key': key, 'Content-Type': 'image/png' }, body: bytes });
    assert.equal((await upload('bad', Buffer.from('plain text'))).status, 400);
    assert.equal((await upload('truncated', png.subarray(0, 25))).status, 400);
    const image = await (await upload('one', png)).json();
    assert.equal((await (await upload('one', png)).json()).id, image.id);
    assert.deepEqual(Buffer.from(await (await api(scope + '/attachments/' + image.id)).arrayBuffer()), png);
    assert.equal((await api(other + '/attachments/' + image.id)).status, 404);
    assert.equal((await api(other + '/conversations/' + otherConversation + '/turns',
      { key: 'other', text: 'Describe this.', attachments: [image.id] })).status, 404);
    runtime.preferences.configure(a, { chat: 'mixed', background: 'default' });
    assert.equal((await api(turns, { key: 'mixed', text: 'Do not drop the image.', attachments: [image.id] })).status, 422);
    assert.deepEqual(store.messages(a, conversation), []);
    runtime.preferences.configure(a, { chat: 'default', background: 'default' });
    const input = { key: 'first', text: 'Describe the photo.', attachments: [image.id] };
    const accepted = await api(turns, input);
    assert.equal(accepted.status, 202);
    const operation = await accepted.json();
    assert.match(await (await api(scope + '/operations/' + operation.id + '/events')).text(), /event: completed/);
    const photo = requests[0].input.messages.at(-1).content.find(part => part.type === 'image_url');
    assert.equal(photo.image_url.url, raw);
    assert.equal((await (await api(turns, input)).json()).id, operation.id);
    assert.equal((await api(turns, { key: 'first', text: input.text })).status, 409);
    assert.equal(store.messages(a, conversation)[0].attachments[0].id, image.id);
    const next = await (await api(turns, { key: 'second', text: 'Thank you.' })).json();
    await (await api(scope + '/operations/' + next.id + '/events')).text();
    assert.ok(!JSON.stringify(requests[1].input.messages).includes(raw));
    assert.equal(requests.length, 2);
    const compatibility = await api('/v1/chat/completions', { model: a,
      messages: [{ role: 'user', content: 'Look at this again.' }], tamanitomo_attachments: [image.id] });
    assert.equal(compatibility.status, 200);
    assert.ok(JSON.stringify(requests.at(-1).input.messages).includes(raw));
    const completions = '/v1/chat/completions';
    const inline = { role: 'user', content: [{ type: 'text', text: 'Read this Chat Completions image.' },
      { type: 'image_url', image_url: { url: raw } }] };
    const first = await api(completions, { model: a, messages: [inline] }, { 'Idempotency-Key': 'inline-image' });
    assert.equal(first.status, 200);
    const firstId = (await first.json()).id;
    const apiThread = first.headers.get('x-tamanitomo-conversation');
    assert.equal(requests.at(-1).input.messages.at(-1).content.find(part => part.type === 'image_url').image_url.url, raw);
    runtime.preferences.configure(a, { chat: 'text', background: 'default' });
    const retry = await api(completions, { model: a, messages: [inline] },
      { 'Idempotency-Key': 'inline-image', 'X-Tamanitomo-Conversation': apiThread });
    assert.equal((await retry.json()).id, firstId);
    runtime.preferences.configure(a, { chat: 'default', background: 'default' });

    const history = [inline, { role: 'assistant', content: 'Fixture reply.' }, { role: 'user', content: 'Continue.' }];
    const mismatchedImage = { ...inline, content: [inline.content[0], { type: 'image_url',
      image_url: { url: 'data:image/png;base64,eA==' } }] };
    assert.equal((await api(completions, { model: a, messages: [mismatchedImage, ...history.slice(1)] })).status, 409);
    assert.equal((await api(completions, { model: a, messages: history })).status, 200);
    assert.ok(!JSON.stringify(requests.at(-1).input.messages).includes(raw));
    const responses = await api('/v1/responses', { model: a, input: [{ role: 'user',
      content: [{ type: 'input_text', text: 'Read this Responses image.' }, { type: 'input_image', image_url: raw }] }] });
    assert.equal(responses.status, 200);
    assert.equal(requests.at(-1).input.messages.at(-1).content.find(part => part.type === 'image_url').image_url.url, raw);
    const remote = { role: 'user', content: [{ type: 'text', text: 'Look at this.' },
      { type: 'image_url', image_url: { url: 'https://never-send.example/photo.png' } }] };
    assert.equal((await api(completions, { model: a, messages: [remote] })).status, 400);
    assert.equal(requests.length, 6);
  } finally {
    if (service) await service.stop();
    store.close();
    await new Promise(resolve => provider.close(resolve));
    await rm(root, { force: true, recursive: true });
  }
});
