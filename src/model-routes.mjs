const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'];

function locality(url) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

function normalize(route, index, namespace) {
  if (!route || typeof route.model !== 'string' || !route.model.trim() ||
      (route.reasoning !== undefined && !thinkingLevels.includes(route.reasoning)) ||
      (route.vision !== undefined && typeof route.vision !== 'boolean')) {
    throw new Error('Invalid model route or reasoning effort.');
  }
  const normalized = { model: route.model, reasoning: route.reasoning ?? 'off', apiKey: route.apiKey, vision: route.vision === true };
  if (route.baseUrl) {
    const url = new URL(route.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('Use an HTTP(S) model base URL without embedded credentials.');
    }
    return { ...normalized, provider: 'tamanitomo-endpoint-' + namespace + '-' + index,
      baseUrl: url.href.replace(/\/$/, ''), local: locality(url) };
  }
  if (typeof route.provider !== 'string' || !route.provider.trim()) throw new Error('Choose a model provider.');
  return { ...normalized, provider: route.provider, local: false };
}

export async function registerRoutes(models, input, {
  allowRemoteFallback = false, namespace = 'default', credentials = new Map(),
} = {}) {
  if (!Array.isArray(input) || !input.length || input.length > 10) throw new Error('Configure one to ten model routes.');
  let entries = input.map((route, index) => normalize(route, index, namespace));
  if (entries[0].local && !allowRemoteFallback) entries = entries.filter(route => route.local);
  const updated = new Map();
  for (const route of entries) {
    if (route.baseUrl) {
      models.registerProvider(route.provider, {
        baseUrl: route.baseUrl, apiKey: route.apiKey || 'not-required', api: 'openai-completions',
        models: [{ id: route.model, type: 'chat', name: route.model, reasoning: false, input: route.vision ? ['text', 'image'] : ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 16384, maxTokens: 1024 }],
      });
    } else if (route.apiKey) {
      const current = credentials.get(route.provider);
      if (current && current !== route.apiKey) throw new Error('A named provider may only have one credential per process.');
      credentials.set(route.provider, route.apiKey);
      updated.set(route.provider, route.apiKey);
    }
  }
  for (const [provider, key] of updated) await models.setRuntimeApiKey(provider, key);
  for (const route of entries) {
    if (!models.getModel(route.provider, route.model)) throw new Error('Configured model unavailable: ' + route.model);
  }
  const images = entries.every(route => models.getModel(route.provider, route.model).input.includes('image'));
  let selected = entries[0];
  if (entries.length > 1) {
    selected = { provider: 'tamanitomo-routing-' + namespace, model: 'ordered', reasoning: entries[0].reasoning };
    models.registerVirtualModel({
      provider: selected.provider, id: selected.model, name: 'Ordered companion routes',
      thinkingLevels, input: images ? ['text', 'image'] : ['text'], contextWindow: Math.min(...entries.map(route => models.getModel(route.provider, route.model).contextWindow)),
      route(request) {
        const previous = request.reason === 'user' ? 0 : (request.state?.index ?? 0);
        const index = request.reason === 'retry' ? previous + 1 : previous;
        const next = entries[index];
        if (!next) throw new Error('Configured model routes were exhausted.');
        return { model: models.getModel(next.provider, next.model), thinkingLevel: next.reasoning, state: { index } };
      },
    });
  }
  return { selected, images, fallbacks: entries.length - 1, primary: entries[0].model, local: entries.every(entry => entry.local) };
}
