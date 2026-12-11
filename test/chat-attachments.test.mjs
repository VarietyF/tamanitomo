import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { createPiRuntime } from '../src/pi-runtime.mjs';
import { createService } from '../src/service.mjs';
import { telegramIngress, telegramPhotoDownload } from '../src/telegram.mjs';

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
    const downloads = [], replies = [];
    const downloadPhoto = telegramPhotoDownload({ botToken: '12:fixture', fetchImpl: async (url, options) => {
      downloads.push({ url, options });
      if (url.endsWith('/getFile')) {
        const { file_id: fileId } = JSON.parse(options.body);
        const filePath = fileId === 'wrong_path' ? '../image.png' : 'photos/example.png';
        return Response.json({ ok: true, result: { file_path: filePath, file_size: png.length } });
      }
      return new Response(png, { headers: { 'Content-Type': 'image/png' } });
    } });
    const telegram = { secret: Buffer.from('webhook'), ingress: telegramIngress({
      store, profileId: a, chatId: '51', ownerId: '51', downloadPhoto,
      deliver: async message => { replies.push(message); return 'sent'; },
    }) };
    service = createService({ store, runtime, telegram, token: 'test-token', log: { error() {} } });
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

    const photoUpdate = { update_id: 47, message: { from: { id: 51, is_bot: false }, chat: { id: 51, type: 'private' },
      photo: [{ file_id: 'photo_small' }, { file_id: 'photo_full', file_size: png.length },
        { file_id: 'photo_too_large', file_size: 4 * 1024 * 1024 }] } };
    const submit = update => api('/integrations/telegram', update, { 'X-Telegram-Bot-Api-Secret-Token': 'webhook' });
    assert.equal((await submit({ ...photoUpdate, message: { ...photoUpdate.message, from: { id: 52, is_bot: false } } })).status, 200);
    runtime.preferences.configure(a, { chat: 'text', background: 'default' });
    assert.equal((await submit(photoUpdate)).status, 422);
    assert.deepEqual(downloads, []);
    runtime.preferences.configure(a, { chat: 'default', background: 'default' });

    const deliveries = await Promise.all([submit(photoUpdate), submit(photoUpdate)]);
    assert.ok(deliveries.every(delivery => delivery.status === 200));
    const thread = store.conversations(a).find(row => row.channel === 'telegram');
    const [imageMessage] = store.messages(a, thread.id);
    assert.equal(imageMessage.content, '');
    assert.equal(imageMessage.attachments.length, 1);
    const photoOperation = store.externalTurn(a, 'telegram', String(photoUpdate.update_id)).operation;
    assert.match(await (await api(scope + '/operations/' + photoOperation.id + '/events')).text(), /event: completed/);
    assert.equal(replies.length, 1);
    assert.equal(requests.length, 7);
    assert.equal(requests.at(-1).input.messages.at(-1).content.find(part => part.type === 'image_url').image_url.url, raw);
    assert.deepEqual(downloads.map(({ url }) => url), [
      'https://api.telegram.org/bot12:fixture/getFile', 'https://api.telegram.org/file/bot12:fixture/photos/example.png',
    ]);
    assert.deepEqual(JSON.parse(downloads[0].options.body), { file_id: 'photo_full' });
    assert.ok(downloads.every(({ options }) => options.redirect === 'error'));
    assert.equal((await submit(photoUpdate)).status, 200);
    assert.equal(downloads.length, 2);

    const unsafe = { ...photoUpdate, update_id: 48, message: { ...photoUpdate.message, photo: [{ file_id: 'wrong_path' }] } };
    assert.equal((await submit(unsafe)).status, 502);
    assert.equal(downloads.length, 3);
    assert.equal(requests.length, 7);
  } finally {
    if (service) await service.stop();
    store.close();
    await new Promise(resolve => provider.close(resolve));
    await rm(root, { force: true, recursive: true });
  }
});
