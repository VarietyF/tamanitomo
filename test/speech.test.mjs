import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { createService } from '../src/service.mjs';
import { createSpeech } from '../src/speech.mjs';

test('speech routes transcribe and synthesize through the configured provider, without recording a chat turn', async () => {
  const store = new Store(':memory:');
  const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
  const calls = [];
  const speech = createSpeech({ base: 'https://speech.example.test/v1', key: 'synthetic',
    transcriptionModel: 'decoder', speechModel: 'speaker', voice: 'sample',
    fetchImpl: async (url, init) => {
      calls.push(url);
      assert.equal(init.headers.Authorization, 'Bearer synthetic');
      if (url.endsWith('/transcriptions')) {
        assert.equal(init.body.get('model'), 'decoder');
        assert.equal(init.body.get('file').type, 'audio/webm');
        assert.equal(init.body.get('file').name, 'speech.webm');
        return Response.json({ text: 'Recorded words.' });
      }
      assert.equal(JSON.parse(init.body).voice, 'sample');
      return new Response('ID3fixture', { headers: { 'Content-Type': 'audio/mpeg' } });
    },
  });
  const service = createService({ store, runtime: {}, speech, token: 'test-secret' });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const root = 'http://127.0.0.1:' + service.server.address().port + '/api/profiles/' + profile + '/speech';
  const auth = { Authorization: 'Bearer test-secret' };
  try {
    assert.equal((await fetch(root)).status, 401);
    const res = await fetch(root + '/transcribe', { method: 'POST', headers: { ...auth, 'Content-Type': 'audio/webm' }, body: 'sample audio' });
    assert.deepEqual(await res.json(), { text: 'Recorded words.' });
    const output = await fetch(root + '/speak', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Reply.' }) });
    assert.equal(output.headers.get('content-type'), 'audio/mpeg');
    assert.equal(await output.text(), 'ID3fixture');
    assert.equal((await fetch(root + '/transcribe', { method: 'POST', headers: { ...auth, 'Content-Type': 'text/html' },
      body: 'invalid' })).status, 415);
    assert.deepEqual(store.conversations(profile), []);
    assert.deepEqual(calls, ['https://speech.example.test/v1/audio/transcriptions', 'https://speech.example.test/v1/audio/speech']);
  } finally { await service.stop(); store.close(); }
});
