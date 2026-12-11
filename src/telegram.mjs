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
