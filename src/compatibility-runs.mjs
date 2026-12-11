import { createHash, randomUUID } from 'node:crypto';
import { acceptChat, changes, conversationHeaders, priorResponseConversation, requestedSessionKey, writeEvent } from './openai-ingress.mjs';
import { Rejected, text } from './store.mjs';

const active = new Set(['queued', 'running']);
const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
const eventNames = {
  queued: 'run.queued', running: 'run.running', stopping: 'run.stopping',
  completed: 'run.completed', failed: 'run.failed', cancelled: 'run.cancelled', interrupted: 'run.interrupted',
  delta: 'message.delta', 'tool.started': 'tool.started', 'tool.completed': 'tool.completed',
};
const supportedRunFields = new Set(['model', 'input', 'session_id', 'previous_response_id', 'tamanitomo_attachments']);
const headers = { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' };

function runId(operation) {
  return 'run_' + operation.replaceAll('-', '');
}

function runRecord(store, id, model) {
  const match = /^run_([a-f0-9]{8})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{4})([a-f0-9]{12})$/.exec(id);
  const record = match && store.one('SELECT operation,profile FROM compatibility_runs WHERE operation=?', match.slice(1).join('-'));
  if (!record || (model !== null && model !== record.profile)) throw new Rejected(404, 'Run not found.');
  return record;
}

function requestFingerprint(input, target) {
  function canonical(_key, value) {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value;
  }
  let serialized;
  try { serialized = JSON.stringify([input, target], canonical); }
  catch { throw new Rejected(400, 'Invalid run request structure.'); }
  return createHash('sha256').update(serialized).digest('hex');
}

function runStatus(store, { operation, profile }) {
  const row = store.operation(profile, operation);
  const last = store.one("SELECT kind,at FROM events WHERE operation=? AND kind<>'timing' ORDER BY seq DESC LIMIT 1", operation);
  const stopping = active.has(row.state) && store.one("SELECT 1 FROM events WHERE operation=? AND kind='stopping'", operation);
  const status = { object: 'hermes.run', run_id: runId(operation), session_id: row.conversation, model: profile,
    status: stopping ? 'stopping' : row.state, created_at: row.created / 1000,
    updated_at: (last?.at ?? row.ended ?? row.created) / 1000 };
  if (last) status.last_event = eventNames[last.kind];
  if (active.has(row.state)) return status;

  status.completed = row.state === 'completed';
  status.partial = false;
  status.interrupted = ['interrupted', 'cancelled'].includes(row.state);
  if (row.error) status.error = row.error;
  if (status.completed) {
    status.output = store.one("SELECT content FROM messages WHERE operation=? AND speaker='companion'", operation)?.content ?? '';
  }
  const measurement = store.one("SELECT data FROM events WHERE operation=? AND kind='timing' ORDER BY seq DESC LIMIT 1", operation);
  const usage = measurement && JSON.parse(measurement.data);
  if (usage?.reportedUsage) {
    const input = usage.input + usage.cacheRead + usage.cacheWrite;
    status.usage = { input_tokens: input, output_tokens: usage.output, total_tokens: input + usage.output,
      cache_read_tokens: usage.cacheRead, cache_write_tokens: usage.cacheWrite };
  }
  return status;
}

export async function createRun({ store, input, request, response, start, checkImages, json }) {
  if (Object.keys(input).some(field => !supportedRunFields.has(field))) {
    throw new Rejected(400, 'Use the configured companion model, input, and optional session ID or previous response ID.');
  }
  const key = request.headers['idempotency-key'] ?? randomUUID();
  if (!/^[!-~]{1,255}$/.test(key)) throw new Rejected(400, 'Idempotency-Key must be 1–255 visible ASCII characters.');
  const session = input.session_id === undefined ? null : text(input.session_id, 'Session ID', 128);
  const chain = priorResponseConversation(store, input);
  if (session && chain && session !== chain) throw new Rejected(409, 'The previous response belongs to a different conversation.');
  const target = session ?? chain;
  const messages = typeof input.input === 'string' ? [{ role: 'user', content: input.input }] : input.input;
  const fingerprint = requestFingerprint(input, [request.headers['x-tamanitomo-conversation'], requestedSessionKey(request)]);
  const { profile, conversation, sessionKey, operation, created } = await acceptChat(store, { ...input, messages }, request,
    checkImages, target, { key, fingerprint });
  if (created) start(operation.id);
  else response.setHeader('Idempotency-Replayed', 'true');
  conversationHeaders(response, conversation, sessionKey);
  return json(response, 202, { run_id: runId(operation.id), status: created ? 'started' :
    runStatus(store, { operation: operation.id, profile }).status, replayed: !created });
}

export async function runRoute({ request, response, store, id, action, url, waitForTurn, stop, json }) {
  const record = runRecord(store, id, url.searchParams.get('model'));
  if (!action && request.method === 'GET') return json(response, 200, runStatus(store, record));
  if (action === 'stop' && request.method === 'POST') {
    const current = runStatus(store, record);
    if (terminal.has(current.status)) return json(response, 200, current);
    stop(record.operation);
    return json(response, 200, { run_id: id, status: 'stopping' });
  }
  if (action !== 'events' || request.method !== 'GET') throw new Rejected(404, 'Route not found.');
  const cursor = request.headers['last-event-id'] ?? url.searchParams.get('last_seq') ?? '0';
  if (!/^(?:-1|\d{1,15})$/.test(cursor)) throw new Rejected(400, 'Invalid event cursor.');
  response.writeHead(200, headers);
  response.write(': open\n\n');
  let lastWrite = performance.now();
  async function wait(id, stream) {
    await waitForTurn(id, stream);
    if (!stream.destroyed && !stream.writableNeedDrain && performance.now() - lastWrite >= 15_000) {
      stream.write(': keepalive\n\n');
      lastWrite = performance.now();
    }
  }
  for await (const row of changes(store, record.profile, record.operation, response, wait, Number(cursor))) {
    const event = eventNames[row.kind];
    if (!event) continue;
    const data = JSON.parse(row.data);
    let payload = data;
    if (row.kind === 'delta') payload = { delta: data.text };
    else if (terminal.has(row.kind)) {
      const { completed, partial, interrupted, output, error, usage } = runStatus(store, record);
      payload = { completed, partial, interrupted, output, error, usage };
    }
    await writeEvent(response, JSON.stringify({ event, run_id: id, timestamp: row.at / 1000, ...payload, seq: row.seq }),
      null, row.seq);
    lastWrite = performance.now();
  }
  if (!response.destroyed) response.end(': stream closed\n\n');
}
