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

export function telegramIngress({ store, profileId, chatId, ownerId, deliver }) {
  if (!/^\d+$/.test(chatId) || !/^\d+$/.test(ownerId) || !profileId || !deliver) {
    throw new Error('Telegram input requires a verified private chat, owner ID and profile.');
  }
  return {
    accept(update) {
      const message = update.message;
      if (!Number.isSafeInteger(update.update_id) || update.update_id < 0 ||
          message?.chat?.type !== 'private' || String(message.chat.id) !== chatId ||
          message.from?.is_bot !== false || String(message.from.id) !== ownerId ||
          typeof message.text !== 'string' || !message.text.trim()) return null;
      return store.acceptExternal(profileId, { channel: 'telegram', place: 'Telegram',
        externalId: String(update.update_id), content: message.text });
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
