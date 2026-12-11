import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { Rejected, text } from './store.mjs';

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

function messageContent(message) {
  if (typeof message?.content === 'string') return message.content.trim();
  if (Array.isArray(message?.content) && message.content.every(part => ['text','input_text','output_text'].includes(part?.type) && typeof part.text === 'string')) {
    return message.content.map(part => part.text).join('').trim();
  }
  throw new Rejected(400, 'Send plain text message content.');
}

function acceptChat(store, input, request, checkImages, prior = null) {
  const profile = text(input.model, 'Model', 128);
  const target = request.headers['x-tamanitomo-conversation'] ?? prior;
  if (prior && target !== prior) throw new Rejected(409, 'The previous response belongs to a different conversation.');
  const key = request.headers['idempotency-key'] ?? randomUUID();
  const messages = input.messages;
  if (!Array.isArray(messages) || messages.length > 101 || messages.at(-1)?.role !== 'user' ||
      (input.stream !== undefined && typeof input.stream !== 'boolean') ||
      (input.n !== undefined && input.n !== 1) || input.tools?.length || input.functions?.length ||
      (input.response_format && input.response_format.type !== 'text')) {
    throw new Rejected(400, 'Send text user and assistant messages ending with one user turn.');
  }
  const supplied = messages.map(message => {
    if (!['user', 'assistant'].includes(message?.role)) throw new Rejected(400, 'Use user and assistant message roles.');
    return { speaker: message.role === 'user' ? 'owner' : 'companion', content: messageContent(message) };
  });
  const latest = supplied.pop();
  return store.transaction(() => {
    store.profile(profile);
    const previous = !target && store.one(`SELECT c.id FROM operations o JOIN conversations c ON c.id=o.conversation
      WHERE c.profile=? AND c.channel='openai' AND c.place='API Chat' AND o.client_key=?
      ORDER BY o.created DESC LIMIT 1`, profile, key);
    const existing = target || previous?.id || store.one(`SELECT id FROM conversations WHERE profile=? AND channel='openai'
      AND place='API Chat' AND closed IS NULL ORDER BY created DESC,rowid DESC LIMIT 1`, profile)?.id;
    const conversation = existing ? store.conversation(profile, existing) : store.addConversation(profile, { place: 'API Chat' }, 'openai');
    const retry = store.one('SELECT 1 FROM operations WHERE conversation=? AND client_key=?', conversation.id, key);
    if (!retry && supplied.length) {
      const current = store.all('SELECT speaker,content FROM messages WHERE conversation=? ORDER BY seq DESC LIMIT ?',
        conversation.id, supplied.length).reverse();
      if (current.length !== supplied.length || supplied.some((message, index) =>
        message.speaker !== current[index].speaker || message.content !== current[index].content.trim())) {
        throw new Rejected(409, 'Earlier messages do not match this companion conversation.');
      }
    }
    const accepted = store.acceptLocked(profile, conversation.id, { key, text: latest.content, attachments: input.tamanitomo_attachments }, checkImages);
    return { profile, conversation: conversation.id, ...accepted };
  });
}

function usageOf(timing) {
  if (!timing?.reportedUsage) return undefined;
  const prompt = timing.input + timing.cacheRead + timing.cacheWrite;
  return { prompt_tokens: prompt, completion_tokens: timing.output, total_tokens: prompt + timing.output,
    prompt_tokens_details: { cached_tokens: timing.cacheRead } };
}

async function *changes(store, profile, id, response, waitForTurn) {
  let after = 0;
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

async function write(response, value, event = null) {
  if (response.destroyed) return;
  const prefix = event ? 'event: ' + event + '\n' : '';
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
  const { profile, conversation, operation, created } = acceptChat(store, input, request, checkImages);
  if (created) start(operation.id);
  response.setHeader('X-Tamanitomo-Conversation', conversation);
  const base = { id: 'chatcmpl-' + operation.id, created: Math.floor(operation.created / 1000), model: profile };
  const usingStream = input.stream === true;
  let timing;
  let sentText = false;
  function chunk(delta, reason = null) {
    return { ...base, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: reason }] };
  }
  if (usingStream) {
    response.writeHead(200, headers);
    await write(response, JSON.stringify(chunk({ role: 'assistant', content: '' })));
  }
  for await (const event of changes(store, profile, operation.id, response, waitForTurn)) {
    if (event.kind === 'timing') timing = JSON.parse(event.data);
    if (usingStream && event.kind === 'delta') {
      sentText = true;
      await write(response, JSON.stringify(chunk({ content: JSON.parse(event.data).text })));
    }
  }
  if (response.destroyed) return;
  const final = store.operation(profile, operation.id);
  if (final.state !== 'completed') {
    const error = openAIError(502, final.error || ('Companion turn ended as ' + final.state + '.'));
    if (!usingStream) return json(response, 502, error);
    await write(response, JSON.stringify(error));
    response.end('data: [DONE]\n\n');
    return;
  }
  const content = store.one("SELECT content FROM messages WHERE operation=? AND speaker='companion'", operation.id)?.content;
  const usage = usageOf(timing);
  if (!usingStream) return json(response, 200, { ...base, object: 'chat.completion', usage,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
  if (!sentText && content) await write(response, JSON.stringify(chunk({ content })));
  await write(response, JSON.stringify(chunk({}, 'stop')));
  if (input.stream_options?.include_usage && usage) {
    await write(response, JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [], usage }));
  }
  response.end('data: [DONE]\n\n');
}

export async function createResponse({ store, input, request, response, start, waitForTurn, checkImages, json }) {
  if (input.instructions || input.tools?.length || input.background || input.store === false ||
      (input.text?.format && input.text.format.type !== 'text')) {
    throw new Rejected(400, 'This endpoint accepts durable companion text responses with the configured persona and tools.');
  }
  let prior = null;
  if (input.previous_response_id != null) {
    if (typeof input.previous_response_id !== 'string' || !/^resp_[a-f0-9-]{36}$/.test(input.previous_response_id)) {
      throw new Rejected(400, 'Use a valid previous response ID.');
    }
    const original = store.operation(text(input.model, 'Model', 128), input.previous_response_id.slice(5));
    if (original.state !== 'completed') throw new Rejected(409, 'Wait for the previous response to finish.');
    prior = original.conversation;
  }
  const messages = typeof input.input === 'string' ? [{ role: 'user', content: input.input }] : input.input;
  const { profile, conversation, operation, created } = acceptChat(store, { ...input, messages }, request, checkImages, prior);
  if (created) start(operation.id);
  response.setHeader('X-Tamanitomo-Conversation', conversation);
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
    return write(response, JSON.stringify({ type, sequence_number: sequence++, ...fields }), type);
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
