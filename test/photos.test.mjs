import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Albums } from '../src/albums.mjs';
import { Photos } from '../src/photos.mjs';
import { openAIImages, comfyImages } from '../src/image-providers.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR42mNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==', 'base64');

test('image generation isolates profiles and requires review before regular use', async () => {
  const store = new Store(':memory:');
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const stranger = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Gentle' }).id;
    const calls = [];
    const images = openAIImages({ base: 'https://example.test/v1', model: 'image-model', key: 'synthetic',
      fetchImpl: async (url, init) => { calls.push({ url, init }); return Response.json({ data: [{ b64_json: png.toString('base64') }] }); } });
    const photos = new Photos(store, { providers: new Map([['openai-images', images]]) });
    const request = { key: 'same-request', provider: 'openai-images', prompt: 'A garden' };
    const created = photos.generate(profile, request);
    assert.equal(photos.generate(profile, request).id, created.id);
    await photos.inflight.get(created.id).task;
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://example.test/v1/images/generations');
    assert.equal(JSON.parse(calls[0].init.body).prompt, 'A garden');
    assert.throws(() => photos.bytes(stranger, created.id, true), /not available/);
    assert.throws(() => photos.bytes(profile, created.id), /Review/);
    assert.deepEqual(Buffer.from(photos.bytes(profile, created.id, true).image), png);
    assert.equal(photos.review(profile, created.id, 'approved').review, 'approved');
    assert.equal(photos.bytes(profile, created.id).type, 'image/png');
    photos.review(profile, created.id, 'held');
    assert.throws(() => photos.bytes(profile, created.id), /Review/);
    assert.deepEqual(photos.list(stranger), []);
  } finally { store.close(); }
});

test('ComfyUI submits a copied workflow, selects the configured output, and fetches its local image', async () => {
  const workflow = { positive: { inputs: { text: 'Original' } }, save: { inputs: {} } };
  const visits = [];
  const render = comfyImages({ base: 'http://127.0.0.1:8188', workflow, promptNode: 'positive', outputNode: 'save',
    fetchImpl: async (url, init) => {
      visits.push(new URL(url));
      if (url.endsWith('/prompt')) {
        assert.equal(JSON.parse(init.body).prompt.positive.inputs.text, 'New');
        return Response.json({ prompt_id: 'sample' });
      }
      if (url.endsWith('/history/sample')) return Response.json({
        sample: { outputs: { save: { images: [{ filename: 'Scene 01.png', subfolder: 'test' }] } } },
      });
      return new Response(png);
    },
  });
  assert.deepEqual(await render({ prompt: 'New', signal: AbortSignal.timeout(1000) }), png);
  assert.equal(workflow.positive.inputs.text, 'Original');
  assert.equal(visits[2].searchParams.get('filename'), 'Scene 01.png');
});

test('photo preview and review work through authenticated HTTP routes', async () => {
  const { createService } = await import('../src/service.mjs');
  const store = new Store(':memory:');
  const photos = new Photos(store, { providers: new Map([['sample', async () => png]]) });
  const a = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
  const b = store.addProfile({ name: 'Oak', owner: 'Sam', persona: 'Gentle' }).id;
  const service = createService({ store, runtime: {}, photos, albums: new Albums(store), token: 'test-secret' });
  await new Promise(resolve => service.server.listen(0, '127.0.0.1', resolve));
  const root = 'http://127.0.0.1:' + service.server.address().port;
  const auth = { Authorization: 'Bearer test-secret' };
  const path = '/api/profiles/' + a + '/photos';
  const post = data => ({ method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  try {
    assert.equal((await fetch(root + path)).status, 401);
    const requested = await fetch(root + path, post({ key: 'one', provider: 'sample', prompt: 'A garden' }));
    assert.equal(requested.status, 202);
    const { id } = await requested.json();
    await photos.inflight.get(id)?.task;
    const photoPath = root + path + '/' + id;
    assert.equal((await fetch(photoPath + '/image', { headers: auth })).status, 409);
    assert.equal((await fetch(photoPath + '/album', post({ album: 'Favorites' }))).status, 409);
    assert.equal((await fetch(root + '/api/profiles/' + b + '/photos/' + id + '/preview', { headers: auth })).status, 404);
    const preview = await fetch(photoPath + '/preview', { headers: auth });
    assert.equal(preview.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await preview.arrayBuffer()), png);
    assert.equal((await fetch(photoPath + '/review', post({ choice: 'approved' }))).status, 200);
    assert.equal((await fetch(photoPath + '/image', { headers: auth })).status, 200);
    const kept = await fetch(photoPath + '/album', post({ album: 'Favorites' }));
    assert.equal(kept.status, 201);
    const favorite = await kept.json();
    const album = root + '/api/profiles/' + a + '/albums/' + favorite.album;
    assert.equal((await (await fetch(album, { headers: auth })).json()).length, 1);
    const view = await fetch(album + '/' + favorite.id, { headers: auth });
    assert.equal(view.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await view.arrayBuffer()), png);
    const foreign = root + '/api/profiles/' + b + '/albums/' + favorite.album;
    assert.equal((await fetch(foreign, { headers: auth })).status, 404);
    assert.equal((await fetch(foreign + '/' + favorite.id, { headers: auth })).status, 404);
    const upload = data => fetch(album + '/upload?name=owner.png', { method: 'POST',
      headers: { ...auth, 'Content-Type': 'image/png', 'Idempotency-Key': 'upload-one' }, body: data });
    assert.equal((await upload(Buffer.from('not an image'))).status, 400);
    const imported = await upload(png);
    assert.equal(imported.status, 201);
    assert.equal((await (await upload(png)).json()).id, (await imported.json()).id);
  } finally { await Promise.all([service.stop(), photos.stop()]); store.close(); }
});

test('timeline captures a public episode once and retention preserves manual photos and albums', async () => {
  const { Presence } = await import('../src/presence.mjs');
  let now = Date.parse('2026-03-19T13:00:00Z');
  const store = new Store(':memory:', () => now);
  try {
    const profile = store.addProfile({ name: 'Lark', owner: 'Sam', persona: 'Friendly' }).id;
    const presence = new Presence(store);
    const dress = presence.addClothes(profile, { name: 'Dress', coverage: 'full' });
    presence.record(profile, { key: 'scene', previous: null, phase: 'awake', scope: 'public',
      outfit: [dress.id], activity: 'Reading', location: 'Park', mood: 'Calm' });
    let count = 0;
    const photos = new Photos(store, { providers: new Map([['sample', async () => { count++; return png; }]]) });
    const run = () => photos.capture({ profile, occurrence: now, presence });
    assert.equal((await run()).state, 'skipped');
    photos.configureTimeline(profile, { enabled: true, provider: 'sample', retentionDays: 1, budgetMiB: 16 });
    assert.equal((await run()).state, 'completed');
    assert.equal((await run()).state, 'skipped');
    const manual = photos.generate(profile, { key: 'manual', provider: 'sample', prompt: 'A plant' });
    await photos.inflight.get(manual.id).task;
    assert.equal(count, 2);
    const albums = new Albums(store);
    const automatic = photos.list(profile).find(row => row.origin === 'timeline');
    photos.review(profile, automatic.id, 'approved');
    const favorite = albums.favorite(profile, automatic.id, {});
    photos.configureTimeline(profile, { enabled: true, provider: 'sample', retentionDays: 1, budgetMiB: 16 });
    store.run('UPDATE timeline_policy SET budget_bytes=? WHERE profile=?', 1, profile);
    assert.equal(photos.cleanup({ profile, occurrence: now }).state, 'completed');
    assert.deepEqual(Buffer.from(albums.bytes(profile, favorite.album, favorite.id).image), png);
    assert.equal(albums.favorite(profile, automatic.id, {}).id, favorite.id);
    assert.deepEqual(photos.list(profile).map(x => [x.id, x.origin]), [[manual.id, 'manual']]);
    assert.equal((await run()).state, 'skipped');
    assert.equal(count, 2);
  } finally { store.close(); }
});
