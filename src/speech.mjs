import { Rejected, text } from './store.mjs';

export const audioLimit = 12 * 1024 * 1024;
const inputTypes = new Map([
  ['audio/webm', 'webm'], ['audio/ogg', 'ogg'], ['audio/mp4', 'm4a'], ['audio/wav', 'wav'], ['audio/mpeg', 'mp3'],
]);

export function audioInputType(header) {
  const mime = header?.split(';')[0].trim().toLowerCase();
  const suffix = inputTypes.get(mime);
  if (!suffix) throw new Rejected(415, 'Use a supported audio format.');
  return { mime, suffix };
}

async function readProvider(response, limit) {
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Rejected(502, 'The speech provider did not complete the request.');
  }
  let size = 0;
  const parts = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Rejected(502, 'The speech provider response exceeded its limit.');
    parts.push(chunk);
  }
  return Buffer.concat(parts, size);
}

export function createSpeech({ base, key, transcriptionModel, speechModel, voice, fetchImpl = fetch }) {
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Use an HTTP(S) speech API URL without embedded credentials.');
  }
  if (speechModel && !voice) throw new Error('Set a voice for speech playback.');
  const root = url.href.replace(/\/$/, '');
  const auth = key ? { Authorization: 'Bearer ' + key } : {};
  function post(path, body, json = false) {
    return fetchImpl(root + path, { method: 'POST', redirect: 'error', body,
      signal: AbortSignal.timeout(90_000), headers: { ...auth, ...(json ? { 'Content-Type': 'application/json' } : {}) } });
  }
  return {
    transcribe: transcriptionModel ? async (audio, header) => {
      const { mime, suffix } = audioInputType(header);
      if (!audio.length || audio.length > audioLimit) throw new Rejected(413, 'Audio is empty or too large.');
      const form = new FormData();
      form.set('model', transcriptionModel);
      form.set('file', new Blob([audio], { type: mime }), 'speech.' + suffix);
      const data = await readProvider(await post('/audio/transcriptions', form), 256 * 1024);
      try {
        return { text: text(JSON.parse(data.toString()).text, 'Transcription', 12000) };
      } catch { throw new Rejected(502, 'The speech provider returned no usable transcript.'); }
    } : undefined,
    speak: speechModel ? async input => {
      const request = { model: speechModel, voice, input: text(input, 'Speech text', 4000), response_format: 'mp3' };
      const response = await post('/audio/speech', JSON.stringify(request), true);
      const bytes = await readProvider(response, audioLimit);
      if ((response.headers.get('content-type')?.split(';')[0] !== 'audio/mpeg' && bytes.toString('ascii', 0, 3) !== 'ID3') ||
          bytes.length < 4) throw new Rejected(502, 'The speech provider did not return MP3 audio.');
      return bytes;
    } : undefined,
  };
}
