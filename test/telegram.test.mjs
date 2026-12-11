import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { telegramIngress } from '../src/telegram.mjs';
import { createService } from '../src/service.mjs';

test('Telegram webhook verifies a private owner and deduplicates messages and replies', async () => {
  const store = new Store(':memory:');
  const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
  const deliveries = [];
  const ingress = telegramIngress({ store, profileId: profile, chatId: '51', ownerId: '51',
    deliver: async message => { deliveries.push(message); return 'sent'; } });
  const service = createService({ store, token: 'browser', telegram: { secret: Buffer.from('webhook'), ingress },
    runtime: { async run({ emit }) { emit('delta', { text: 'Reply' }); return 'Reply'; } } });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const root = 'http://127.0.0.1:' + service.server.address().port;
  const update = { update_id: 1, message: { from: { id: 51, is_bot: false }, chat: { id: 51, type: 'private' }, text: 'Hello' } };
  const submit = (body, secret = 'webhook') => fetch(root + '/integrations/telegram', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Telegram-Bot-Api-Secret-Token': secret },
    body: JSON.stringify(body),
  });
  try {
    assert.equal((await submit(update, 'invalid')).status, 401);
    assert.equal((await submit({ ...update, message: { ...update.message, chat: { id: 51, type: 'group' } } })).status, 200);
    assert.equal((await submit({ ...update, message: { ...update.message, from: { id: 52, is_bot: false } } })).status, 200);
    assert.deepEqual(store.conversations(profile), []);
    const replies = await Promise.all([submit(update), submit(update)]);
    assert.ok(replies.every(x => x.status === 200));
    const [thread] = store.conversations(profile);
    assert.equal(thread.channel, 'telegram');
    assert.deepEqual(store.messages(profile, thread.id).map(x => x.content), ['Hello', 'Reply']);
    assert.deepEqual(deliveries.map(row => ({ ...row })), [{ profile, text: 'Reply' }]);
    const workspace = store.addConversation(profile, {});
    const { operation } = store.accept(profile, workspace.id, { key: 'app-turn', text: 'Continue here' });
    assert.deepEqual(store.handoff(operation.id).map(row => row.place), ['Telegram', 'Telegram']);
  } finally { await service.stop(); store.close(); }
});
