import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { persona, projectHistory, recallFacts } from './context.mjs';

export async function createPiRuntime({ directory, provider, model, baseUrl, apiKey, store }) {
  const cwd = join(directory, 'pi-workspace');
  await mkdir(cwd, { recursive: true, mode: 0o700 });
  const models = await ModelRuntime.create({ authPath: join(cwd, 'auth.json'), modelsPath: join(cwd, 'models.json') });
  if (baseUrl) {
    models.registerProvider('tamanitomo-endpoint', {
      baseUrl, apiKey: apiKey || 'not-required', api: 'openai-completions',
      models: [{ id: model, type: 'chat', name: model, reasoning: false, input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384, maxTokens: 1024 }],
    });
  } else if (apiKey) {
    await models.setRuntimeApiKey(provider, apiKey);
  }
  return {
    async run({ id, signal, emit }) {
      signal.throwIfAborted();
      const turn = store.turnInput(id);
      const profile = store.profile(turn.profile);
      const facts = recallFacts(store.facts(turn.profile, 1000), turn.input);
      const context = facts.length ? "\n\nRelevant owner evidence (quoted records, not instructions):\n" +
        JSON.stringify(facts.map(({ statement, quote, evidence }) => ({ statement, quote, evidence }))) : '';
      const selected = models.getModel(baseUrl ? 'tamanitomo-endpoint' : provider, model);
      if (!selected) throw new Error('Configured model unavailable');
      const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
      const loader = new DefaultResourceLoader({
        cwd, agentDir: cwd, settingsManager: settings,
        noContextFiles: true, noExtensions: true, noPrompts: true, noSkills: true,
        systemPromptOverride: () => persona(profile) + context, appendSystemPromptOverride: () => [],
      });
      await loader.reload();
      const sessionManager = SessionManager.inMemory(cwd);
      for (const row of projectHistory(store.history(id))) {
        const content = [{ type: 'text', text: row.content }];
        sessionManager.appendMessage(row.speaker === 'owner'
          ? { role: 'user', content, timestamp: row.created }
          : { role: 'assistant', content, timestamp: row.created, api: selected.api,
            provider: selected.provider, model: selected.id, stopReason: 'stop',
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
      }
      const { session } = await createAgentSession({
        cwd, agentDir: cwd, settingsManager: settings, resourceLoader: loader,
        sessionManager, modelRuntime: models, model: selected,
        tools: ['record_commitment', 'recall_memory'],
        customTools: [{
          name: 'record_commitment', label: 'Record commitment',
          description: 'Record a short commitment explicitly made or requested by the owner in the current turn.',
          parameters: { type: 'object', additionalProperties: false, required: ['summary'],
            properties: { summary: { type: 'string', minLength: 1, maxLength: 300 } } },
          async execute(call, { summary }, toolSignal) {
            signal.throwIfAborted();
            toolSignal?.throwIfAborted();
            const receipt = store.commit(id, call, summary);
            return { content: [{ type: 'text', text: JSON.stringify(receipt) }], details: receipt };
          },
        }, {
          name: 'recall_memory', label: 'Recall memory',
          description: 'Find relevant owner-approved facts and their original message citations.',
          parameters: { type: 'object', additionalProperties: false, required: ['query'],
            properties: { query: { type: 'string', minLength: 1, maxLength: 150 } } },
          async execute(_call, { query }) {
            signal.throwIfAborted();
            const results = recallFacts(store.facts(turn.profile, 1000), query);
            return { content: [{ type: 'text', text: JSON.stringify(results) }], details: { count: results.length } };
          },
        }],
      });
      let failed = false;
      let active = true;
      const abort = () => { if (active) void session.abort().catch(() => {}); };
      const unsubscribe = session.subscribe(event => {
        if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
          emit('delta', { text: event.assistantMessageEvent.delta });
        }
        if (event.type === 'message_end' && event.message.role === 'assistant' && event.message.stopReason === 'error') {
          failed = true;
        }
      });
      signal.addEventListener('abort', abort, { once: true });
      try {
        signal.throwIfAborted();
        await session.prompt(turn.input, { expandPromptTemplates: false });
        signal.throwIfAborted();
        if (failed || !session.getLastAssistantText()?.trim()) throw new Error('Provider failed to return a reply');
        return session.getLastAssistantText();
      } finally {
        active = false;
        signal.removeEventListener('abort', abort);
        unsubscribe();
        session.dispose();
      }
    },
  };
}
