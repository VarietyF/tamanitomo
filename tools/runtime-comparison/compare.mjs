import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strict as assert } from 'node:assert';
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';

const scratch = await mkdtemp(join(tmpdir(), 'tamanitomo-runtime-'));
const measured = { pi: [], dsh: [] };
const persona = 'You are a synthetic companion in a runtime comparison fixture.';
const modelId = 'deepseek-v4-flash';
const expected = 'Fixture companion reply.';
const arrivals = new Map();

function respond(req, res) {
  const buffers = [];
  req.on('data', chunk => buffers.push(chunk));
  req.on('end', () => {
    const raw = Buffer.concat(buffers);
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: modelId }] }));
      return;
    }
    const label = req.url.split('/')[1];
    arrivals.set(label, { at: performance.now(), requestBytes: raw.length });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (req.url.includes('messages')) {
      const event = (type, fields) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
      event('message_start', { message: { id: 'fixture', type: 'message', role: 'assistant', content: [], model: modelId, stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: expected } });
      event('content_block_stop', { index: 0 });
      event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } });
      event('message_stop', {});
    } else {
      const base = { id: 'fixture', object: 'chat.completion.chunk', created: 1, model: modelId };
      for (const [delta, finish_reason] of [[{ role: 'assistant', content: expected }, null], [{}, 'stop']]) {
        res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n');
      }
      res.write('data: [DONE]\n\n');
    }
    res.end();
  });
}

const server = createServer(respond);
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + server.address().port;
const piDir = join(scratch, 'pi');
const dshDir = join(scratch, 'dsh');
await Promise.all([mkdir(piDir), mkdir(dshDir)]);
const dsh = new DeepSeekHarness({
  profile: 'sdk-minimal', cwd: scratch, processCwd: scratch, dshHome: dshDir,
  provider: 'deepseek-official', model: modelId,
  env: { PATH: process.env.PATH, DEEPSEEK_API_KEY: 'synthetic', DEEPSEEK_BASE_URL: url + '/dsh',
    DSH_SYSTEM_PROMPT: persona },
  initializeTimeoutMs: 15000, requestTimeoutMs: 15000,
});
let pi;
try {
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const models = await ModelRuntime.create({ authPath: join(piDir, 'auth.json'), modelsPath: join(piDir, 'models.json') });
  models.registerProvider('fixture', {
    baseUrl: url + '/pi/v1', apiKey: 'synthetic', api: 'openai-completions',
    models: [{ type: 'chat', id: modelId, name: 'fixture', reasoning: false, input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 }],
  });
  const loader = new DefaultResourceLoader({
    cwd: scratch, agentDir: piDir, settingsManager: settings,
    systemPromptOverride: () => persona, appendSystemPromptOverride: () => [],
    noContextFiles: true, noSkills: true, noExtensions: true,
  });
  await loader.reload();
  ({ session: pi } = await createAgentSession({
    cwd: scratch, agentDir: piDir, model: models.getModel('fixture', modelId),
    modelRuntime: models, sessionManager: SessionManager.create(scratch, join(piDir, 'sessions')),
    settingsManager: settings, resourceLoader: loader, noTools: true,
  }));
  const clients = {
    pi: async prompt => {
      await pi.prompt(prompt);
      return pi.getLastAssistantText();
    },
    dsh: async prompt => (await dsh.run(prompt)).finalResponse,
  };
  for (let turn = 0; turn <= 50; turn++) {
    for (const name of turn % 2 ? ['pi', 'dsh'] : ['dsh', 'pi']) {
      const started = performance.now();
      arrivals.delete(name);
      const reply = await clients[name]('Fixture turn ' + turn + '. Please reply to the current message.');
      const settled = performance.now();
      assert.equal(reply, expected);
      const wire = arrivals.get(name);
      assert.ok(wire);
      measured[name].push({ turn, requestMs: wire.at - started, settledMs: settled - started, requestBytes: wire.requestBytes });
    }
  }
  function quantile(values, q) {
    return values.toSorted((a, b) => a - b)[Math.ceil(q * values.length) - 1];
  }
  const metrics = Object.fromEntries(Object.entries(measured).map(([name, all]) => {
    const warm = all.slice(1);
    return [name, {
      turns: warm.length, firstTurnMs: all[0].settledMs,
      p50MsToProvider: quantile(warm.map(x => x.requestMs), 0.5),
      p95MsToProvider: quantile(warm.map(x => x.requestMs), 0.95),
      p95MsToSettle: quantile(warm.map(x => x.settledMs), 0.95),
      firstWarmRequestBytes: warm[0].requestBytes, lastWarmRequestBytes: warm.at(-1).requestBytes,
    }];
  }));
  console.log(JSON.stringify({
    node: process.version, os: process.platform, arch: process.arch, metrics,
    caveats: [
      'Single loopback run with immediate scripted outcomes and alternating harness order.',
      'Pi has no tools and DSH uses the stock sdk-minimal tool schemas.',
      'Protocol bytes include different wire formats and are not model input tokens.',
      'Neither harness uses the rewrite context policy here. Real-model TTFT, quality, and production parity are unverified.',
    ],
  }, null, 2));
} finally {
  pi?.dispose();
  try { await dsh.close(); }
  finally {
    await new Promise(resolve => server.close(resolve));
    await rm(scratch, { recursive: true, force: true });
  }
}
