import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Outbox } from '../src/outbox.mjs';

test('outreach is quiet and capped, and a reserved uncertain attempt is never replayed', async () => {
  let now = Date.parse('2026-03-20T01:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    let attempts = 0;
    const outbox = new Outbox(store, { transports: new Map([['fixture', () => { attempts++; throw new Error('timeout'); }]]) });
    outbox.configure(profile, { enabled: true, cap: 1, zone: 'UTC', quietStart: '23:00', quietEnd: '08:00' });
    const first = outbox.queue(profile, { key: 'first', target: 'fixture', body: 'Hello' });
    const second = outbox.queue(profile, { key: 'second', target: 'fixture', body: 'Good morning' });
    assert.equal((await outbox.dispatch(profile)).state, 'skipped');
    const conversation = store.addConversation(profile, {});
    const { operation } = store.accept(profile, conversation.id, { key: 'turn', text: 'I am awake.' });
    store.finish(operation.id, 'completed', { reply: 'Hello!' });
    await Promise.all([outbox.dispatch(profile), outbox.dispatch(profile)]);
    assert.equal(attempts, 1);
    assert.deepEqual(outbox.list(profile).map(row => row.state).sort(), ['queued', 'unknown']);
    assert.equal(outbox.queue(profile, { key: 'first', target: 'fixture', body: 'Hello' }).id, first.id);
    outbox.recover();
    now = Date.parse('2026-03-20T14:00:00Z');
    assert.equal((await outbox.dispatch(profile)).state, 'skipped');
    now = Date.parse('2026-03-21T02:00:00Z');
    await outbox.dispatch(profile);
    assert.equal(attempts, 1);
    assert.equal(outbox.list(profile).find(row => row.id === second.id).state, 'expired');
  } finally { store.close(); }
});

test('restart marks a reserved but unacknowledged send unknown and keeps its cap slot', async () => {
  const store = new Store(':memory:', () => Date.parse('2026-03-20T10:00:00Z'));
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const outbox = new Outbox(store, { transports: new Map([['fixture', () => 'sent']]) });
    outbox.configure(profile, { enabled: true, cap: 1, zone: 'UTC', quietStart: '23:00', quietEnd: '08:00' });
    const entry = outbox.queue(profile, { key: 'first', target: 'fixture', body: 'Hello' });
    assert.equal(outbox.reserve(profile, store.clock()).id, entry.id);
    outbox.recover();
    outbox.queue(profile, { key: 'second', target: 'fixture', body: 'Second' });
    assert.equal((await outbox.dispatch(profile)).state, 'skipped');
    assert.equal(outbox.list(profile).find(row => row.id === entry.id).state, 'unknown');
  } finally { store.close(); }
});

test('Telegram adapter scopes delivery and treats uncertain responses as unknown', async () => {
  const { telegramDelivery } = await import('../src/telegram.mjs');
  const sent = [];
  const deliver = telegramDelivery({
    botToken: '123:synthetic', chatId: '51', profileId: 'one',
    fetchImpl: async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return Response.json({ ok: true, result: { message_id: 7 } });
    },
  });
  assert.equal(await deliver({ profile: 'two', text: 'Skip' }), 'failed');
  assert.equal(sent.length, 0);
  assert.equal(await deliver({ profile: 'one', text: 'Hello' }), 'sent');
  assert.equal(new URL(sent[0].url).hostname, 'api.telegram.org');
  assert.deepEqual(sent[0].body, { chat_id: '51', text: 'Hello' });
  assert.equal(await telegramDelivery({
    botToken: '123:synthetic', chatId: '51', profileId: 'one',
    fetchImpl: async () => Response.json({ ok: false }, { status: 429 }),
  })({ profile: 'one', text: 'Hello' }), 'unknown');
});
