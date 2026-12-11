import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chatImageLimit } from './attachments.mjs';
import { Rejected, text } from './store.mjs';

export const compatibleBodyLimit = 12 * 1024 * 1024 + 65536;
const sessionKeyHeader = 'x-hermes-session-key';
const active = new Set(['queued', 'running']);
const headers = { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' };

export function openAIError(status, message) {
  return { error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error',
    code: status === 401 ? 'invalid_api_key' : null, param: null } };
}

export function listCompanionModels(store) {
  return { object: 'list', data: store.profiles().map(row => ({
    id: row.id, object: 'model', created: Math.floor(row.created / 1000), owned_by: 'tamanitomo',
  })) };
}

export function requestedSessionKey(request) {
  const name = request.headers[sessionKeyHeader]?.trim();
  if (!name) return null;
  if (name.length > 256 || /[\x00-\x1f\x7f]/.test(name)) throw new Rejected(400, 'Invalid session key.');
  return name;
}

export function conversationHeaders(response, conversation, sessionKey) {
  response.setHeader('X-Tamanitomo-Conversation', conversation);
  if (sessionKey) response.setHeader(sessionKeyHeader, sessionKey);
}

function declaredConversation(store, profile, name) {
  return store.one(`SELECT c.id FROM compatibility_sessions s JOIN conversations c ON c.id=s.conversation
    WHERE s.profile=? AND c.profile=s.profile AND s.client_key=? AND c.closed IS NULL`, profile, name)?.id;
}

function decodeInline(url) {
  const match = typeof url === 'string' && /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/u.exec(url);
  if (!match) throw new Rejected(400, 'Send inline PNG, JPEG, or WebP data URLs.');
  if (match[2].length > Math.ceil(chatImageLimit / 3) * 4) throw new Rejected(413, 'Each image must be at most 3 MiB.');
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.length > chatImageLimit) throw new Rejected(413, 'Each image must be at most 3 MiB.');
  if (bytes.toString('base64') !== match[2]) throw new Rejected(400, 'Invalid inline image encoding.');
  return { bytes, extension: match[1] };
}
function imageDigests(images) {
  return images.map(image => createHash('sha256').update(image.bytes).digest('hex'));
}

function apiRetry(store, profile, target, key, affinity) {
  if (target) return store.one('SELECT id,conversation FROM operations WHERE conversation=? AND client_key=?', target, key);
  if (affinity) return;
  return store.one(`SELECT o.id,o.conversation FROM operations o JOIN conversations c ON c.id=o.conversation
    WHERE c.profile=? AND c.channel='openai' AND c.place='API Chat' AND o.client_key=?
    ORDER BY o.created DESC LIMIT 1`, profile, key);
}

function runRetry(store, profile, { key, fingerprint }) {
  const row = store.one(`SELECT r.operation AS id,o.conversation,r.fingerprint
    FROM compatibility_runs r JOIN operations o ON o.id=r.operation WHERE r.profile=? AND r.client_key=?`, profile, key);
  if (!row) return;
  if (row.fingerprint !== fingerprint) throw new Rejected(409, 'Idempotency-Key already names a different run request.');
  return row;
}

function messageContent(message) {
  if (typeof message?.content === 'string') return { content: message.content.trim(), images: [] };
  if (!Array.isArray(message?.content)) throw new Rejected(400, 'Send text or image content.');
  const strings = [], images = [];
  for (const part of message.content) {
    if (['text', 'input_text', 'output_text'].includes(part?.type) && typeof part.text === 'string') strings.push(part.text);
    else if (message.role === 'user' && ['image_url', 'input_image'].includes(part?.type)) {
      if (images.length >= 3) throw new Rejected(400, 'Choose up to three images.');
      const url = part.type === 'image_url' ? part.image_url?.url : part.image_url;
      images.push(decodeInline(url));
    } else throw new Rejected(400, 'Send text or inline image content.');
  }
  return { content: strings.join('').trim(), images };
}

export async function acceptChat(store, input, request, checkImages, prior = null, run = null) {
  const profile = text(input.model, 'Model', 128);
  const target = request.headers['x-tamanitomo-conversation'] ?? prior;
  if (prior && target !== prior) throw new Rejected(409, 'The previous response belongs to a different conversation.');
  const sessionKey = requestedSessionKey(request);
  const affinity = target ? null : sessionKey;
  const key = run ? 'run:' + randomUUID() : text(request.headers['idempotency-key'] ?? randomUUID(), 'Request key', 128);
  if (run) {
    store.profile(profile);
    const previous = runRetry(store, profile, run);
    if (previous) return { profile, conversation: previous.conversation, sessionKey, operation: store.operation(profile, previous.id), created: false };
  }
  const messages = input.messages;
  if (!Array.isArray(messages) || messages.length > 101 || messages.at(-1)?.role !== 'user' ||
      (input.stream !== undefined && typeof input.stream !== 'boolean') ||
      (input.n !== undefined && input.n !== 1) || input.tools?.length || input.functions?.length ||
      (input.response_format && input.response_format.type !== 'text')) {
    throw new Rejected(400, 'Send user and assistant messages ending with one user turn.');
  }
  const supplied = messages.map(message => {
    if (!['user', 'assistant'].includes(message?.role)) throw new Rejected(400, 'Use user and assistant message roles.');
    return { speaker: message.role === 'user' ? 'owner' : 'companion', ...messageContent(message) };
  });
  const latest = supplied.pop();
  let attachments = input.tamanitomo_attachments;
  if (latest.images.length) {
    if (attachments !== undefined) throw new Rejected(400, 'Send inline images or uploaded image IDs in one turn.');
    if (latest.images.reduce((sum, image) => sum + image.bytes.length, 0) > 2 * chatImageLimit) {
      throw new Rejected(413, 'Images must total at most 6 MiB per turn.');
    }
    if (latest.content) text(latest.content, 'Message', 12000);
    store.profile(profile);
    if (target) store.conversation(profile, target);
    const namedTarget = affinity && declaredConversation(store, profile, affinity);
    const previous = !run && apiRetry(store, profile, target ?? namedTarget, key, affinity);
    if (previous) {
      if (JSON.stringify(store.attachments.digests(previous.id)) !== JSON.stringify(imageDigests(latest.images))) {
        throw new Rejected(409, 'Request key already names a different message.');
      }
      attachments = store.attachments.linked(previous.id).map(row => row.id);
    } else {
      checkImages(profile);
      attachments = [];
      for (const [index, image] of latest.images.entries()) {
        const uploadKey = createHash('sha256').update(JSON.stringify([target, affinity, run ? 'run:' + run.key : key, index]))
          .update(image.bytes).digest('hex');
        const row = await store.attachments.upload(profile, { key: 'inline:' + uploadKey,
          name: 'Image ' + (index + 1) + '.' + image.extension, bytes: image.bytes });
        attachments.push(row.id);
      }
    }
  }
  return store.transaction(() => {
    store.profile(profile);
    const namedTarget = affinity && declaredConversation(store, profile, affinity);
    const selected = target ?? namedTarget;
    const previous = run ? runRetry(store, profile, run) : apiRetry(store, profile, selected, key, affinity);
    if (run && previous) {
      return { profile, conversation: previous.conversation, sessionKey, operation: store.operation(profile, previous.id), created: false };
    }
    const existing = selected || previous?.conversation || (!run && !affinity && store.one(`SELECT id FROM conversations WHERE profile=? AND channel='openai'
      AND place='API Chat' AND closed IS NULL ORDER BY created DESC,rowid DESC LIMIT 1`, profile)?.id);
    const place = affinity ? 'API Session' : run ? 'API Run' : 'API Chat';
    const conversation = existing ? store.conversation(profile, existing) : store.addConversation(profile, { place }, 'openai');
    if (!previous && supplied.length) {
      const current = store.all('SELECT speaker,content,operation FROM messages WHERE conversation=? ORDER BY seq DESC LIMIT ?',
        conversation.id, supplied.length).reverse();
      if (current.length !== supplied.length || supplied.some((message, index) => {
        const saved = current[index];
        if (message.speaker !== saved.speaker || message.content !== saved.content.trim()) return true;
        if (!message.images.length) return false;
        const expected = store.attachments.digests(saved.operation);
        const provided = imageDigests(message.images);
        return JSON.stringify(expected) !== JSON.stringify(provided);
      })) {
        throw new Rejected(409, 'Earlier messages do not match this companion conversation.');
      }
    }
    const accepted = store.acceptLocked(profile, conversation.id, { key, text: latest.content, attachments }, checkImages);
    if (affinity && !namedTarget) store.run(`INSERT INTO compatibility_sessions VALUES (?,?,?)
      ON CONFLICT(profile,client_key) DO UPDATE SET conversation=excluded.conversation`, profile, affinity, conversation.id);
    if (run) store.run('INSERT INTO compatibility_runs VALUES (?,?,?,?)', accepted.operation.id, profile, run.key, run.fingerprint);
    return { profile, conversation: conversation.id, sessionKey, ...accepted };
  });
}

function usageOf(timing) {
  if (!timing?.reportedUsage) return undefined;
  const prompt = timing.input + timing.cacheRead + timing.cacheWrite;
  return { prompt_tokens: prompt, completion_tokens: timing.output, total_tokens: prompt + timing.output,
    prompt_tokens_details: { cached_tokens: timing.cacheRead } };
}

export async function *changes(store, profile, id, response, waitForTurn, after = 0) {
  while (!response.destroyed) {
    const rows = store.events(profile, id, after);
    for (const row of rows) {
      after = row.seq;
      yield row;
    }
    if (rows.length) continue;
    if (!active.has(store.operation(profile, id).state)) return;
    await waitForTurn(id, response);
  }
}

export async function writeEvent(response, value, event = null, id = null) {
  if (response.destroyed) return;
  const cursor = id === null ? '' : 'id: ' + id + '\n';
  const prefix = cursor + (event ? 'event: ' + event + '\n' : '');
  if (!response.write(prefix + 'data: ' + value + '\n\n')) {
    const abort = new AbortController();
    const closed = () => abort.abort();
    response.once('close', closed);
    try { await once(response, 'drain', { signal: abort.signal }); }
    catch (error) { if (!response.destroyed) throw error; }
    finally { response.off('close', closed); }
  }
}

export async function chatCompletion({ store, input, request, response, start, waitForTurn, checkImages, json }) {
  const { profile, conversation, sessionKey, operation, created } = await acceptChat(store, input, request, checkImages);
  if (created) start(operation.id);
  conversationHeaders(response, conversation, sessionKey);
  const base = { id: 'chatcmpl-' + operation.id, created: Math.floor(operation.created / 1000), model: profile };
  const usingStream = input.stream === true;
  let timing;
  let sentText = false;
  function chunk(delta, reason = null) {
    return { ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: reason }] };
  }
  if (usingStream) {
    response.writeHead(200, headers);
    await writeEvent(response, JSON.stringify(chunk({ role: 'assistant', content: '' })));
  }
  for await (const event of changes(store, profile, operation.id, response, waitForTurn)) {
    if (event.kind === 'timing') timing = JSON.parse(event.data);
    if (usingStream && event.kind === 'delta') {
      sentText = true;
      await writeEvent(response, JSON.stringify(chunk({ content: JSON.parse(event.data).text })));
    }
  }
  if (response.destroyed) return;
  const final = store.operation(profile, operation.id);
  if (final.state !== 'completed') {
    const error = openAIError(502, final.error || ('Companion turn ended as ' + final.state + '.'));
    if (!usingStream) return json(response, 502, error);
    await writeEvent(response, JSON.stringify(error));
    response.end('data: [DONE]\n\n');
    return;
  }
  const content = store.one("SELECT content FROM messages WHERE operation=? AND speaker='companion'", operation.id)?.content;
  const usage = usageOf(timing);
  if (!usingStream) return json(response, 200, { ...base, object: 'chat.completion', usage,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
  if (!sentText && content) await writeEvent(response, JSON.stringify(chunk({ content })));
  await writeEvent(response, JSON.stringify(chunk({}, 'stop')));
  if (input.stream_options?.include_usage && usage) {
    await writeEvent(response, JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [], usage }));
  }
  response.end('data: [DONE]\n\n');
}

export function priorResponseConversation(store, input) {
  if (input.previous_response_id != null) {
    if (typeof input.previous_response_id !== 'string' || !/^resp_[a-f0-9-]{36}$/.test(input.previous_response_id)) {
      throw new Rejected(400, 'Use a valid previous response ID.');
    }
    const original = store.operation(text(input.model, 'Model', 128), input.previous_response_id.slice(5));
    if (original.state !== 'completed') throw new Rejected(409, 'Wait for the previous response to finish.');
    return original.conversation;
  }
  return null;
}

export async function createResponse({ store, input, request, response, start, waitForTurn, checkImages, json }) {
  if (input.instructions || input.tools?.length || input.background || input.store === false ||
      (input.text?.format && input.text.format.type !== 'text')) {
    throw new Rejected(400, 'This endpoint accepts durable companion text responses with the configured persona and tools.');
  }
  const prior = priorResponseConversation(store, input);
  const messages = typeof input.input === 'string' ? [{ role: 'user', content: input.input }] : input.input;
  const { profile, conversation, sessionKey, operation, created } = await acceptChat(store, { ...input, messages }, request, checkImages, prior);
  if (created) start(operation.id);
  conversationHeaders(response, conversation, sessionKey);
  const base = { id: 'resp_' + operation.id, object: 'response', created_at: Math.floor(operation.created / 1000),
    model: profile, status: 'in_progress', output: [], error: null, usage: null, store: true,
    previous_response_id: input.previous_response_id ?? null };
  const id = 'msg_' + operation.id;
  const empty = { type: 'output_text', text: '', annotations: [], logprobs: [] };
  const item = { id, type: 'message', role: 'assistant', status: 'in_progress', content: [] };
  const position = { item_id: id, output_index: 0, content_index: 0 };
  const streaming = input.stream === true;
  let sequence = 0;
  let timing;
  let sentText = false;
  function event(type, fields) {
    return writeEvent(response, JSON.stringify({ type, sequence_number: sequence++, ...fields }), type);
  }
  if (streaming) {
    response.writeHead(200, headers);
    await event('response.created', { response: base });
    await event('response.in_progress', { response: base });
    await event('response.output_item.added', { output_index: 0, item });
    await event('response.content_part.added', { ...position, part: empty });
  }
  for await (const row of changes(store, profile, operation.id, response, waitForTurn)) {
    if (row.kind === 'timing') timing = JSON.parse(row.data);
    if (streaming && row.kind === 'delta') {
      sentText = true;
      await event('response.output_text.delta', { ...position, delta: JSON.parse(row.data).text, logprobs: [] });
    }
  }
  if (response.destroyed) return;
  const final = store.operation(profile, operation.id);
  if (final.state !== 'completed') {
    const message = final.error || ('Companion turn ended as ' + final.state + '.');
    if (!streaming) return json(response, 502, openAIError(502, message));
    await event('response.failed', { response: { ...base, status: 'failed', error: { code: 'server_error', message } } });
    return response.end();
  }
  const received = store.one("SELECT content FROM messages WHERE operation=? AND speaker='companion'", operation.id)?.content;
  const chatUsage = usageOf(timing);
  const usage = chatUsage ? { input_tokens: chatUsage.prompt_tokens, output_tokens: chatUsage.completion_tokens,
    total_tokens: chatUsage.total_tokens, input_tokens_details: chatUsage.prompt_tokens_details } : null;
  const part = { ...empty, text: received };
  const completeItem = { ...item, status: 'completed', content: [part] };
  const complete = { ...base, status: 'completed', output: [completeItem], usage, completed_at: Math.floor(final.ended / 1000) };
  if (!streaming) return json(response, 200, complete);
  if (!sentText) await event('response.output_text.delta', { ...position, delta: received, logprobs: [] });
  await event('response.output_text.done', { ...position, text: received, logprobs: [] });
  await event('response.content_part.done', { ...position, part });
  await event('response.output_item.done', { output_index: 0, item: completeItem });
  await event('response.completed', { response: complete });
  response.end();
}
