import { chatImageLimit } from './attachments.mjs';
import { Rejected, text } from './store.mjs';

export function telegramDelivery({ botToken, chatId, profileId, fetchImpl = fetch }) {
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(botToken) || !/^-?\d+$/.test(chatId) || !profileId) {
    throw new Error('Telegram delivery requires a bot token, numeric destination, and profile ID.');
  }
  return async ({ profile, text }) => {
    if (profile !== profileId) return 'failed';
    try {
      const response = await fetchImpl('https://api.telegram.org/bot' + botToken + '/sendMessage', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text }),
      });
      const body = await response.json();
      if (response.ok && body.ok && Number.isSafeInteger(body.result?.message_id)) return 'sent';
      return 'unknown';
    } catch { return 'unknown'; }
  };
}

export function telegramPhotoDownload({ botToken, fetchImpl = fetch }) {
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(botToken)) throw new Error('Telegram photos require a bot token.');
  return async fileId => {
    const options = { redirect: 'error', signal: AbortSignal.timeout(10000) };
    try {
      const metadata = await fetchImpl('https://api.telegram.org/bot' + botToken + '/getFile', {
        ...options, method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file_id: fileId }),
      });
      const { ok, result } = await metadata.json();
      const path = result?.file_path;
      if (!metadata.ok || !ok || typeof path !== 'string' || path.length > 512 ||
          !path.split('/').every(part => /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))) {
        throw new Rejected(502, 'Telegram did not provide a usable photo.');
      }
      if (result.file_size > chatImageLimit) throw new Rejected(413, 'Telegram photo exceeds 3 MiB.');
      const download = await fetchImpl('https://api.telegram.org/file/bot' + botToken + '/' + path, options);
      if (!download.ok || !download.body) throw new Rejected(502, 'Telegram photo download failed.');
      if (Number(download.headers.get('content-length')) > chatImageLimit) {
        await download.body.cancel();
        throw new Rejected(413, 'Telegram photo exceeds 3 MiB.');
      }
      let total = 0;
      const chunks = [];
      for await (const chunk of download.body) {
        total += chunk.byteLength;
        if (total > chatImageLimit) throw new Rejected(413, 'Telegram photo exceeds 3 MiB.');
        chunks.push(chunk);
      }
      return { bytes: Buffer.concat(chunks, total), name: path.split('/').at(-1) };
    } catch (error) {
      if (error instanceof Rejected) throw error;
      throw new Rejected(502, 'Telegram photo download failed.');
    }
  };
}

export function telegramIngress({ store, profileId, chatId, ownerId, deliver, downloadPhoto }) {
  if (!/^\d+$/.test(chatId) || !/^\d+$/.test(ownerId) || !profileId || !deliver) {
    throw new Error('Telegram input requires a verified private chat, owner ID and profile.');
  }
  const pending = new Map();
  return {
    async accept(update, checkImages) {
      const message = update?.message;
      if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0 ||
          message?.chat?.type !== 'private' || String(message.chat.id) !== chatId ||
          message.from?.is_bot !== false || String(message.from.id) !== ownerId) return null;
      const externalId = String(update.update_id);
      const turn = { channel: 'telegram', place: 'Telegram', externalId };
      if (typeof message.text === 'string' && message.text.trim()) {
        return store.acceptExternal(profileId, { ...turn, content: message.text });
      }
      if (!downloadPhoto || !Array.isArray(message.photo) || !message.photo.length) return null;
      const existing = store.externalTurn(profileId, turn.channel, externalId);
      if (existing) return existing;
      const photo = message.photo.findLast(size => typeof size?.file_id === 'string' &&
        /^[A-Za-z0-9_-]{1,512}$/.test(size.file_id) && !(size.file_size > chatImageLimit));
      if (!photo) throw new Rejected(413, 'No usable Telegram photo size.');
      const content = typeof message.caption === 'string' && message.caption.trim() ?
        text(message.caption, 'Caption', 12000) : '';
      checkImages(profileId);
      if (!pending.has(externalId)) {
        const upload = (async () => {
          const image = await downloadPhoto(photo.file_id);
          return store.attachments.upload(profileId, { key: 'telegram:' + externalId, ...image });
        })().finally(() => pending.delete(externalId));
        pending.set(externalId, upload);
      }
      const image = await pending.get(externalId);
      return store.acceptExternal(profileId, { ...turn, content, attachments: [image.id] }, checkImages);
    },
    async reply(operation) {
      const message = store.claimExternalReply(operation, 'telegram');
      if (!message) return;
      let status = 'unknown';
      try {
        const outcome = await deliver(message);
        if (outcome === 'sent' || outcome === 'failed') status = outcome;
      } catch { /* An uncertain transport call has a terminal receipt. */ }
      store.finishExternalReply(operation, status);
    },
  };
}
