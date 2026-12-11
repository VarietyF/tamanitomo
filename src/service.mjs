import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { chatImageLimit } from './attachments.mjs';
import { imageLimit } from './image-providers.mjs';
import { audioInputType, audioLimit } from './speech.mjs';
import { Rejected } from './store.mjs';
import { zipVault } from './vault-export.mjs';
import { createVaultNavigation } from './vault-navigation.mjs';
import { chatCompletion, compatibleBodyLimit, createResponse, listCompanionModels, openAIError } from './openai-ingress.mjs';
import { createRun, runRoute } from './compatibility-runs.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
]);

const terminal = new Set(['completed', 'cancelled', 'failed', 'interrupted']);

async function body(req, limit = 65536) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new Rejected(415, 'Use an application/json request.');
  }
  const content = await requestBytes(req, limit);
  try {
    const data = JSON.parse(content);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {
    // All invalid JSON bodies produce the same public error.
  }
  throw new Rejected(400, 'Expected a JSON object.');
}

async function requestBytes(req, limit) {
  let bytes = 0;
  const parts = [];
  for await (const part of req) {
    bytes += part.length;
    if (bytes > limit) throw new Rejected(413, 'Request is too large.');
    parts.push(part);
  }
  return Buffer.concat(parts, bytes);
}

function json(res, status, content) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(content));
}

function download(response, name, mime, bytes) {
  const encoded = encodeURIComponent(name).replace(/[!'()*]/gu, char => '%' + char.charCodeAt(0).toString(16));
  response.writeHead(200, {
    'Content-Type': mime, 'Content-Length': bytes.length, 'Cache-Control': 'no-store',
    'Content-Disposition': "attachment; filename*=UTF-8''" + encoded,
  });
  response.end(bytes);
}

function sameToken(expected, candidate) {
  const given = Buffer.from(candidate);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export function createService({ store, runtime, scheduler, outbox, telegram, journal, vault, checkin, offRecord, health, photos, albums, speech, presence, quietHours, reflections, sensors, relationship, work, projects, investigations, calendar, cast, hygiene, loops, perspectives, token, log = console }) {
  const operations = new Map();
  const navigation = vault && createVaultNavigation(vault);
  const listeners = new Map();
  function checkImages(profile) {
    if (!runtime.acceptsImages?.(profile)) throw new Rejected(422, 'Choose a conversation model plan that accepts images on every route.');
  }
  const expected = Buffer.from(token);
  if (!expected.length) throw new Error('An access token is required.');
  store.recover();
  runtime.approvals?.recover();
  store.recoverExternalReplies();

  function wake(id) {
    for (const ready of listeners.get(id) ?? []) ready();
  }

  function waitForTurn(id, response) {
    if (response.destroyed) return Promise.resolve();
    return new Promise(resolve => {
      const current = listeners.get(id) ?? new Set();
      function ready() {
        clearTimeout(timeout);
        response.off('close', ready);
        current.delete(ready);
        if (!current.size) listeners.delete(id);
        resolve();
      }
      const timeout = setTimeout(ready, 1000);
      timeout.unref();
      current.add(ready);
      listeners.set(id, current);
      response.once('close', ready);
    });
  }

  function start(id) {
    const controller = new AbortController();
    const done = (async () => {
      if (!store.claim(id)) return;
      let pending = '';
      let timer;
      let firstDelta = true;
      function flush() {
        clearTimeout(timer);
        timer = undefined;
        if (!pending) return;
        const text = pending;
        pending = '';
        store.appendEvent(id, 'delta', { text });
        wake(id);
      }
      function emit(kind, data) {
        if (controller.signal.aborted) return;
        if (kind !== 'delta') {
          flush();
          store.appendEvent(id, kind, data);
          wake(id);
          return;
        }
        pending += data.text;
        if (firstDelta || pending.length >= 4096) {
          firstDelta = false;
          flush();
        } else if (timer === undefined) {
          timer = setTimeout(() => {
            try { flush(); }
            catch { log.error('Could not write streamed text', { operation: id }); }
          }, 25);
        }
      }
      try {
        const reply = await runtime.run({ id, signal: controller.signal, emit, notify: () => wake(id) });
        flush();
        const cancelled = controller.signal.aborted;
        store.finish(id, cancelled ? 'cancelled' : 'completed', { reply });
        wake(id);
        if (!cancelled) await settleTelegram(id);
      } catch (error) {
        try { flush(); }
        catch { log.error('Could not write streamed text', { operation: id }); }
        if (controller.signal.aborted) store.finish(id, 'cancelled');
        else {
          log.error('A companion turn failed', { operation: id });
          const message = error instanceof Rejected && error.status === 503
            ? error.message : 'The model turn failed. Check the configured provider and model.';
          store.finish(id, 'failed', { error: message });
        }
        wake(id);
      }
    })();
    operations.set(id, { controller, done });
    void done.catch(() => log.error('Could not settle an operation', { operation: id })).finally(() => operations.delete(id));
  }

  function stopRun(id) {
    const running = operations.get(id);
    if (!running || running.controller.signal.aborted) return;
    store.appendEvent(id, 'stopping', {});
    wake(id);
    running.controller.abort();
  }

  async function settleTelegram(id) {
    if (!telegram) return;
    try { await telegram.ingress.reply(id); }
    catch { log.error('Could not settle Telegram reply', { operation: id }); }
  }

  async function stream(req, res, profile, id, url) {
    store.operation(profile, id);
    const cursor = req.headers['last-event-id'] || url.searchParams.get('after') || '0';
    if (!/^\d{1,15}$/.test(cursor)) throw new Rejected(400, 'Invalid event cursor.');
    let after = Number(cursor);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    while (!res.destroyed) {
      const events = store.events(profile, id, after);
      for (const event of events) {
        after = event.seq;
        res.write(`id: ${event.seq}\nevent: ${event.kind}\ndata: ${event.data}\n\n`);
      }
      if (events.length === 200) continue;
      if (terminal.has(store.operation(profile, id).state)) break;
      await waitForTurn(id, res);
    }
    res.end();
  }

  async function dispatch(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'");
    if (req.method === 'GET' && assets.has(url.pathname)) {
      const [filename, mime] = assets.get(url.pathname);
      const content = await readFile(new URL('./public/' + filename, import.meta.url));
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
      res.end(content);
      return;
    }
    if (telegram && url.pathname === '/integrations/telegram' && req.method === 'POST') {
      if (!sameToken(telegram.secret, req.headers['x-telegram-bot-api-secret-token'] ?? '')) {
        throw new Rejected(401, 'Invalid integration credentials.');
      }
      try {
        const accepted = await telegram.ingress.accept(await body(req), checkImages);
        if (accepted?.created) start(accepted.operation.id);
      } catch (error) {
        if (error instanceof Rejected && error.status === 409) {
          throw new Rejected(503, 'The conversation is busy. Retry the update.');
        }
        throw error;
      }
      return json(res, 200, { ok: true });
    }
    if (!sameToken(expected, (req.headers.authorization ?? '').replace(/^Bearer /, ''))) {
      throw new Rejected(401, 'Enter the server access token.');
    }
    if (parts[0] === 'v1' && parts[1] === 'runs') {
      if (parts.length === 2 && req.method === 'POST') {
        return createRun({ store, input: await body(req, compatibleBodyLimit), request: req, response: res, start, checkImages, approvals: runtime.approvals, json });
      }
      if (parts.length === 3 || parts.length === 4) {
        return runRoute({ store, request: req, response: res, id: parts[2], action: parts[3], url,
          waitForTurn, stop: stopRun, readBody: body, steer: runtime.steer, approvals: runtime.approvals, wake, json });
      }
    }
    if (url.pathname === '/v1/models' && req.method === 'GET') return json(res, 200, listCompanionModels(store));
    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      return chatCompletion({ store, input: await body(req, compatibleBodyLimit), request: req, response: res, start, waitForTurn, checkImages, json });
    }
    if (url.pathname === '/v1/responses' && req.method === 'POST') {
      return createResponse({ store, input: await body(req, compatibleBodyLimit), request: req, response: res, start, waitForTurn, checkImages, json });
    }
    const [api, resource, profile, section, id, action] = parts;
    if (api !== 'api' || resource !== 'profiles' || parts.length > 6) throw new Rejected(404, 'Route not found.');
    if (parts.length === 2) {
      if (req.method === 'GET') return json(res, 200, store.profiles());
      if (req.method === 'POST') return json(res, 201, store.addProfile(await body(req)));
    }
    if (runtime.preferences && section === 'model-settings' && parts.length === 5 && req.method === 'POST') {
      return json(res, 200, runtime.preferences.configureJob(profile, id, (await body(req)).plan));
    }
    if (runtime.preferences && section === 'model-settings' && parts.length === 4) {
      if (req.method === 'GET') return json(res, 200, runtime.preferences.read(profile));
      if (req.method === 'POST') return json(res, 200, runtime.preferences.configure(profile, await body(req)));
    }
    if (runtime.approvals && section === 'tool-review') {
      if (parts.length === 4 && req.method === 'GET') return json(res, 200, runtime.approvals.state(profile));
      if (parts.length === 4 && req.method === 'POST') {
        return json(res, 200, runtime.approvals.configure(profile, (await body(req)).enabled));
      }
      if (parts.length === 5 && req.method === 'POST') {
        const input = await body(req);
        return json(res, 200, runtime.approvals.respond(profile, null, { ...input, request_id: id }));
      }
    }
    if (vault && section === 'vault' && parts.length === 5) {
      if (id === 'download' && req.method === 'GET') {
        const path = url.searchParams.get('path');
        const { content } = await vault.read(profile, path);
        return download(res, path.split('/').at(-1), 'text/markdown; charset=utf-8', Buffer.from(content));
      }
      if (id === 'export' && req.method === 'GET') {
        const closed = new AbortController();
        const abort = () => closed.abort();
        res.once('close', abort);
        try {
          const archive = await vault.exportNotes(profile, notes => zipVault(notes, closed.signal));
          if (!res.destroyed) return download(res, 'companion-vault.zip', 'application/zip', archive);
        } finally { res.off('close', abort); }
        return;
      }
      if (id === 'moves' && req.method === 'GET') return json(res, 200, vault.pendingMoves(profile));
      if (id === 'resume-move' && req.method === 'POST') {
        return json(res, 200, await vault.resumeMove(profile, (await body(req)).id));
      }
      if (id === 'folders' && req.method === 'GET') return json(res, 200, await vault.folders(profile));
      if (id === 'trash' && req.method === 'GET') return json(res, 200, vault.trashList(profile));
      if (req.method === 'POST') {
        if (id === 'mkdir') return json(res, 201, await vault.mkdir(profile, (await body(req)).path));
        if (id === 'duplicate') return json(res, 201, await vault.duplicate(profile, await body(req)));
        if (id === 'trash') return json(res, 200, await vault.trash(profile, await body(req)));
        if (id === 'restore') return json(res, 200, await vault.restore(profile, (await body(req)).id));
      }
    }
    if (navigation && section === 'vault' && id === 'move' && parts.length === 5 && req.method === 'POST') {
      return json(res, 200, await navigation.move(profile, await body(req)));
    }
    if (navigation && section === 'vault' && parts.length === 5 && req.method === 'GET') {
      if (id === 'search') return json(res, 200, await navigation.search(profile, url.searchParams.get('q')));
      if (id === 'backlinks') return json(res, 200, await navigation.backlinks(profile, url.searchParams.get('path')));
      if (id === 'resolve') return json(res, 200, await navigation.resolve(profile, Object.fromEntries(url.searchParams)));
    }
    if (vault && section === 'vault' && parts.length === 4 && req.method === 'GET') {
      const notePath = url.searchParams.get('path');
      if (notePath === null) return json(res, 200, await vault.list(profile));
      const note = await vault.read(profile, notePath);
      return json(res, 200, { ...note, shared: vault.shared(profile, notePath, note.version) });
    }
    if (vault && section === 'vault' && id === 'share' && parts.length === 5 && req.method === 'POST') {
      return json(res, 200, await vault.share(profile, url.searchParams.get('path'), await body(req)));
    }
    if (vault && section === 'vault' && parts.length === 4 && req.method === 'PUT') {
      return json(res, 200, await vault.write(profile, url.searchParams.get('path'), await body(req, 7 * 1024 * 1024)));
    }
    if (reflections && section === 'reflections' && parts.length === 4 && req.method === 'GET') {
      return json(res, 200, reflections.list(profile, url.searchParams.get('kind')));
    }
    if (journal && section === 'journal' && parts.length === 4) {
      if (req.method === 'GET') return json(res, 200, journal.list(profile, url.searchParams.get('day')));
      if (req.method === 'POST') return json(res, 201, journal.note(profile, await body(req)));
    }
    if (journal && section === 'journal' && parts.length === 5 && req.method === 'GET') {
      return json(res, 200, journal.entry(profile, id));
    }
    if (cast && section === 'cast') {
      if (parts.length === 4 && req.method === 'GET') return json(res, 200, cast.list(profile));
      if (parts.length === 4 && req.method === 'POST') return json(res, 201, cast.add(profile, await body(req)));
      if (parts.length === 5 && req.method === 'DELETE') {
        cast.retire(profile, id);
        return json(res, 200, { ok: true });
      }
    }
    if (calendar && section === 'calendar') {
      if (parts.length === 4 && req.method === 'GET') return json(res, 200, calendar.week(profile, url.searchParams.get('day')));
      if (parts.length === 4 && req.method === 'POST') return json(res, 201, calendar.add(profile, await body(req)));
      if (parts.length === 5 && req.method === 'DELETE') {
        calendar.retire(profile, id);
        return json(res, 200, { ok: true });
      }
    }
    if (perspectives && section === 'perspectives') {
      if (parts.length === 4 && req.method === 'GET') {
        store.profile(profile);
        return json(res, 200, perspectives.current(profile, true));
      }
      if (parts.length === 5 && req.method === 'GET') return json(res, 200, perspectives.history(profile, id));
      if (action === 'support' && req.method === 'POST') {
        const input = await body(req);
        return json(res, 200, perspectives.markSupport(profile, id, input.status, input.reason));
      }
    }
    if (investigations && section === 'investigations') {
      if (parts.length === 4 && req.method === 'GET') return json(res, 200, investigations.list(profile));
      if (parts.length === 4 && req.method === 'POST') return json(res, 201, await investigations.start(profile, await body(req)));
      if (parts.length === 5 && req.method === 'GET') return json(res, 200, investigations.history(profile, id));
      if (parts.length === 5 && req.method === 'POST') {
        return json(res, 200, { id: await investigations.update(profile, id, await body(req), outbox?.policy(profile).zone ?? 'UTC') });
      }
    }
    if (projects && section === 'projects') {
      if (parts.length === 4 && req.method === 'GET') return json(res, 200, projects.list(profile));
      if (parts.length === 4 && req.method === 'POST') {
        return json(res, 201, projects.publicProject(await projects.start(profile, await body(req))));
      }
      if (parts.length === 5 && req.method === 'GET') return json(res, 200, projects.history(profile, id));
      if (action === 'sources' && req.method === 'POST') {
        return json(res, 200, { id: await projects.repin(profile, id, await body(req), outbox?.policy(profile).zone ?? 'UTC') });
      }
      if (action === 'end' && req.method === 'POST') {
        return json(res, 200, { id: projects.close(profile, id, await body(req), outbox?.policy(profile).zone ?? 'UTC') });
      }
    }
    if (work && section === 'work') {
      if (parts.length === 4 && req.method === 'GET') return json(res, 200, work.list(profile));
      if (parts.length === 4 && req.method === 'POST') return json(res, 201, await work.request(profile, await body(req)));
      if (parts.length === 5 && req.method === 'DELETE') {
        work.cancel(profile, id);
        return json(res, 200, { ok: true });
      }
    }
    if (hygiene && section === 'archive' && parts.length === 4 && req.method === 'GET') {
      return json(res, 200, hygiene.list(profile, url.searchParams.get('month')));
    }
    if (relationship && section === 'relationship') {
      if (parts.length === 4 && req.method === 'GET') return json(res, 200, relationship.read(profile));
      if (parts.length === 4 && req.method === 'POST') return json(res, 200, relationship.configure(profile, await body(req)));
      if (parts.length === 5 && id === 'events' && req.method === 'POST') return json(res, 201, relationship.record(profile, await body(req)));
      if (parts.length === 5 && id === 'absences' && req.method === 'POST') return json(res, 201, relationship.absence(profile, await body(req)));
    }
    if (sensors && section === 'sensors' && id === 'sleep' && parts.length === 5 && req.method === 'POST') {
      return json(res, 200, sensors.reportSleep(profile, await body(req)));
    }
    if (sensors && section === 'sensors' && parts.length === 4) {
      if (req.method === 'GET') return json(res, 200, { policy: sensors.policy(profile), readings: sensors.current(profile) });
      if (req.method === 'POST') return json(res, 200, sensors.configure(profile, await body(req)));
    }
    if (quietHours && section === 'outreach' && id === 'quiet-history' && parts.length === 5 && req.method === 'GET') {
      return json(res, 200, quietHours.history(profile));
    }
    if (outbox && section === 'outreach' && parts.length === 4) {
      if (req.method === 'GET') return json(res, 200, outbox.policy(profile));
      if (req.method === 'POST') return json(res, 200, outbox.configure(profile, await body(req)));
    }
    if (outbox && section === 'outbox' && parts.length === 4) {
      if (req.method === 'GET') return json(res, 200, outbox.list(profile));
      if (req.method === 'POST') return json(res, 202, outbox.queue(profile, await body(req)));
    }
    if (health && section === 'health' && id === 'recall-drill' && parts.length === 5 && req.method === 'POST') {
      return json(res, 200, health.drill(profile));
    }
    if (health && section === 'health' && parts.length === 4 && req.method === 'GET') {
      return json(res, 200, health.read(profile));
    }
    if (scheduler && section === 'jobs' && parts.length === 4) {
      if (req.method === 'GET') return json(res, 200, scheduler.list(profile));
      if (req.method === 'POST') return json(res, 200, scheduler.upsert(profile, await body(req)));
    }
    if (scheduler && outbox && section === 'jobs' && id === 'defaults' && parts.length === 5 && req.method === 'POST') {
      return json(res, 201, scheduler.seed(profile, await body(req), zone => outbox.initializePolicy(profile, zone)));
    }
    if (scheduler && section === 'jobs' && id && action === 'runs' && req.method === 'GET') {
      return json(res, 200, scheduler.runs(profile, id));
    }
    if (presence && parts.length === 4 && section === 'presence') {
      if (req.method === 'GET') return json(res, 200, { current: presence.current(profile), history: presence.history(profile) });
      if (req.method === 'POST') return json(res, 201, presence.record(profile, await body(req)));
    }
    if (presence && parts.length === 4 && section === 'wardrobe') {
      if (req.method === 'GET') return json(res, 200, presence.clothes(profile));
      if (req.method === 'POST') return json(res, 201, presence.addClothes(profile, await body(req)));
    }
    if (section === 'speech' && parts.length === 4 && req.method === 'GET') {
      store.profile(profile);
      return json(res, 200, { transcribe: Boolean(speech?.transcribe), speak: Boolean(speech?.speak) });
    }
    if (speech?.transcribe && section === 'speech' && id === 'transcribe' && parts.length === 5 && req.method === 'POST') {
      store.profile(profile);
      const type = req.headers['content-type'];
      audioInputType(type);
      return json(res, 200, await speech.transcribe(await requestBytes(req, audioLimit), type));
    }
    if (speech?.speak && section === 'speech' && id === 'speak' && parts.length === 5 && req.method === 'POST') {
      store.profile(profile);
      const bytes = await speech.speak((await body(req)).text);
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' });
      res.end(bytes);
      return;
    }
    if (photos && section === 'photo-timeline' && parts.length === 4) {
      if (req.method === 'GET') return json(res, 200, photos.timelinePolicy(profile));
      if (req.method === 'POST') return json(res, 200, photos.configureTimeline(profile, await body(req)));
    }
    if (photos && section === 'photos' && parts.length === 4) {
      if (req.method === 'GET') return json(res, 200, { providers: [...photos.providers.keys()], photos: photos.list(profile) });
      if (req.method === 'POST') return json(res, 202, photos.generate(profile, await body(req)));
    }
    if (albums && section === 'albums') {
      if (parts.length === 4 && req.method === 'GET') return json(res, 200, albums.list(profile));
      if (parts.length === 4 && req.method === 'POST') return json(res, 201, albums.album(profile, (await body(req)).name));
      if (parts.length === 5 && req.method === 'GET') return json(res, 200, albums.listImages(profile, id));
      if (id && action === 'upload' && req.method === 'POST') {
        return json(res, 201, albums.upload(profile, id, { name: url.searchParams.get('name'),
          key: req.headers['idempotency-key'] ?? '', bytes: await requestBytes(req, imageLimit) }));
      }
      if (id && action && req.method === 'GET') {
        const image = albums.bytes(profile, id, action);
        res.writeHead(200, { 'Content-Type': image.type, 'Cache-Control': 'no-store' });
        res.end(image.image);
        return;
      }
    }
    if (albums && section === 'photos' && id && action === 'album' && req.method === 'POST') {
      return json(res, 201, albums.favorite(profile, id, await body(req)));
    }
    if (photos && section === 'photos' && id && action === 'review' && req.method === 'POST') {
      return json(res, 200, photos.review(profile, id, (await body(req)).choice));
    }
    if (photos && section === 'photos' && id && ['image', 'preview'].includes(action) && req.method === 'GET') {
      const photo = photos.bytes(profile, id, action === 'preview');
      res.writeHead(200, { 'Content-Type': photo.type, 'Cache-Control': 'no-store' });
      res.end(photo.image);
      return;
    }
    if (offRecord && section === 'private' && parts.length === 4) {
      if (req.method === 'GET') { store.profile(profile); return json(res, 200, offRecord.active(profile)); }
      if (req.method === 'POST') return json(res, 201, offRecord.start(profile));
    }
    if (offRecord && section === 'private' && id === 'kept' && parts.length === 5 && req.method === 'GET') {
      return json(res, 200, offRecord.kept(profile));
    }
    if (offRecord && section === 'private' && id && action === 'keep') {
      if (req.method === 'POST') return json(res, 201, offRecord.keep(profile, id, await body(req)));
      if (req.method === 'DELETE') return json(res, 200, offRecord.forget(profile, id));
    }
    if (offRecord && section === 'private' && id && action === 'turns' && req.method === 'POST') {
      return json(res, 200, await offRecord.turn(profile, id, await body(req, 256 * 1024)));
    }
    if (offRecord && section === 'private' && id && action === 'end' && req.method === 'POST') {
      return json(res, 200, offRecord.end(profile, id));
    }
    if (checkin && section === 'held-facts' && parts.length === 4 && req.method === 'GET') {
      return json(res, 200, checkin.list(profile));
    }
    if (checkin && section === 'held-facts' && id && action === 'review' && req.method === 'POST') {
      const input = await body(req);
      return json(res, 200, checkin.review(profile, id, input.decision, input.supersedes));
    }
    if (section === 'facts' && parts.length === 4) {
      if (req.method === 'GET') return json(res, 200, store.facts(profile));
      if (req.method === 'POST') return json(res, 201, store.remember({ ...await body(req), profile }));
    }
    if (section === 'facts' && id && action === 'forget' && req.method === 'POST') {
      return json(res, 200, store.forget(profile, id));
    }
    if (section === 'history' && id === 'recall' && parts.length === 5 && req.method === 'GET') {
      return json(res, 200, store.recallTranscript(profile, url.searchParams.get('query')));
    }
    if (section === 'history' && parts.length === 4 && req.method === 'GET') {
      return json(res, 200, store.searchOwnerMessages(profile, url.searchParams.get('query')));
    }
    if (loops && section === 'loops') {
      if (parts.length === 4 && req.method === 'GET') return json(res, 200, loops.list(profile));
      if (parts.length === 4 && req.method === 'POST') return json(res, 201, loops.add(profile, await body(req)));
      if (parts.length === 5 && req.method === 'POST') return json(res, 200, loops.revise(profile, id, await body(req)));
      if (action === 'history' && req.method === 'GET') return json(res, 200, loops.history(profile, id));
    }
    if (section === 'commitments' && parts.length === 4 && req.method === 'GET') {
      return json(res, 200, store.commitments(profile));
    }
    if (section === 'attachments') {
      if (parts.length === 4 && req.method === 'GET') {
        store.profile(profile);
        return json(res, 200, { images: Boolean(runtime.acceptsImages?.(profile)) });
      }
      if (parts.length === 4 && req.method === 'POST') {
        checkImages(profile);
        const upload = await store.attachments.upload(profile, { name: url.searchParams.get('name'),
          key: req.headers['idempotency-key'] ?? '', bytes: await requestBytes(req, chatImageLimit) });
        return json(res, 201, upload);
      }
      if (parts.length === 5 && req.method === 'GET') {
        const image = store.attachments.get(profile, id);
        res.writeHead(200, { 'Content-Type': image.type, 'Cache-Control': 'no-store' });
        res.end(image.data);
        return;
      }
      if (parts.length === 5 && req.method === 'DELETE') {
        store.attachments.discard(profile, id);
        return json(res, 200, { ok: true });
      }
    }
    if (section === 'conversations' && parts.length === 4) {
      if (req.method === 'GET') return json(res, 200, store.conversations(profile));
      if (req.method === 'POST') return json(res, 201, store.addConversation(profile, await body(req)));
    }
    if (section === 'conversations' && action === 'timing' && req.method === 'GET') {
      return json(res, 200, store.turnTiming(profile, id));
    }
    if (section === 'conversations' && action === 'messages' && req.method === 'GET') {
      return json(res, 200, store.messages(profile, id));
    }
    if (section === 'conversations' && action === 'turns' && req.method === 'POST') {
      const { operation, created } = store.accept(profile, id, await body(req), checkImages);
      if (created) start(operation.id);
      return json(res, 202, operation);
    }
    if (section === 'operations' && action === 'events' && req.method === 'GET') {
      return stream(req, res, profile, id, url);
    }
    if (section === 'operations' && !action && req.method === 'GET') {
      return json(res, 200, store.operation(profile, id));
    }
    if (section === 'operations' && action === 'cancel' && req.method === 'POST') {
      store.operation(profile, id);
      operations.get(id)?.controller.abort();
      return json(res, 202, store.operation(profile, id));
    }
    throw new Rejected(404, 'Route not found.');
  }

  const server = createServer((req, res) => {
    void dispatch(req, res).catch(error => {
      if (res.headersSent) { res.destroy(); return; }
      if (!(error instanceof Rejected)) log.error('Request failed', { type: error?.name });
      const status = error instanceof Rejected ? error.status : 500;
      const message = error instanceof Rejected ? error.message : 'The service could not complete the request.';
      json(res, status, req.url?.startsWith('/v1/') ? openAIError(status, message) : { error: message });
    });
  });
  return {
    server,
    async recoverReplies() {
      if (!telegram) return;
      for (const { operation } of store.externalReplies('telegram')) await settleTelegram(operation);
    },
    async stop() {
      const closing = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      for (const { controller } of operations.values()) controller.abort();
      await Promise.allSettled([...operations.values()].map(({ done }) => done));
      await closing;
    },
  };
}
