import { setTimeout as delay } from 'node:timers/promises';

export const imageLimit = 12 * 1024 * 1024;

export function imageType(bytes) {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
      bytes.toString('ascii', 12, 16) === 'IHDR') return 'image/png';
  if (bytes.length >= 8 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.length >= 16 && bytes.toString('ascii', 0, 4) === 'RIFF' &&
      bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  throw new Error('Unsupported or invalid image.');
}

function endpoint(base) {
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTP(S) image provider URL without embedded credentials.');
  }
  return url.href.replace(/\/$/, '');
}

async function bounded(response, max) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Image provider did not return a successful response.');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > max) throw new Error('Image provider response exceeds its size limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function request(fetchImpl, url, signal, data, auth) {
  return fetchImpl(url, {
    redirect: 'error', signal,
    ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}),
    headers: { ...(data ? { 'Content-Type': 'application/json' } : {}),
      ...(auth ? { Authorization: 'Bearer ' + auth } : {}) },
  });
}

export function openAIImages({ base, model, key, fetchImpl = fetch }) {
  const root = endpoint(base);
  if (!model || !key) throw new Error('Image generation requires a model and API credential.');
  return async ({ prompt, signal }) => {
    const response = await request(fetchImpl, root + '/images/generations', signal, { model, prompt, n: 1 }, key);
    const parsed = JSON.parse((await bounded(response, imageLimit * 1.4)).toString());
    const encoded = parsed.data?.[0]?.b64_json;
    if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
      throw new Error('Image provider did not return embedded image bytes.');
    }
    return Buffer.from(encoded, 'base64');
  };
}

export function comfyImages({ base, workflow, promptNode, promptInput = 'text', outputNode,
  fetchImpl = fetch, pollMs = 1000 }) {
  const root = endpoint(base);
  if (!workflow?.[promptNode]?.inputs || !Object.hasOwn(workflow[promptNode].inputs, promptInput) || !workflow[outputNode]) {
    throw new Error('The saved workflow must specify prompt input and image output nodes.');
  }
  return async ({ prompt, signal }) => {
    const graph = structuredClone(workflow);
    graph[promptNode].inputs[promptInput] = prompt;
    const queued = JSON.parse((await bounded(await request(fetchImpl, root + '/prompt', signal, { prompt: graph }), 65536)).toString());
    if (typeof queued.prompt_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(queued.prompt_id)) {
      throw new Error('ComfyUI did not return a valid generation ID.');
    }
    for (;;) {
      signal.throwIfAborted();
      const data = await request(fetchImpl, root + '/history/' + queued.prompt_id, signal);
      const job = JSON.parse((await bounded(data, 4 * 1024 * 1024)).toString())[queued.prompt_id];
      const image = job?.outputs?.[outputNode]?.images?.[0];
      if (image && typeof image.filename === 'string') {
        const query = new URLSearchParams({ filename: image.filename, subfolder: image.subfolder ?? '',
          type: image.type ?? 'output' });
        return bounded(await request(fetchImpl, root + '/view?' + query, signal), imageLimit);
      }
      if (job?.status?.completed || job?.status?.status_str === 'error') {
        throw new Error('ComfyUI finished without the expected image output.');
      }
      await delay(pollMs, undefined, { signal });
    }
  };
}
