const maxHistoryUnits = 2400;

export function projectHistory(history) {
  const selected = [];
  let units = 0;
  // Retain complete owner/companion pairs and charge UTF-8 bytes conservatively.
  for (let i = history.length - 2; i >= 0; i -= 2) {
    const [owner, companion] = history.slice(i, i + 2);
    if (owner.speaker !== 'owner' || companion.speaker !== 'companion') break;
    const guidance = (owner.guidance ?? []).reduce((total, item) => total + Buffer.byteLength(item) + 16, 0);
    const cost = Buffer.byteLength(owner.content) + Buffer.byteLength(companion.content) + 32 + guidance;
    if (units + cost > maxHistoryUnits) break;
    units += cost;
    selected.unshift(owner, companion);
  }
  return selected;
}

export const chatTextBudget = 8192;

function textUnits(value) {
  // Byte weighting accounts for dense non-ASCII text more conservatively than chars / 4.
  return Math.ceil(Buffer.byteLength(value) / 2);
}

function requestUnits(message) {
  let cost = 16;
  if (typeof message.content === 'string') cost += textUnits(message.content);
  else for (const part of message.content ?? []) {
    if (part.type === 'text') cost += textUnits(part.text);
    if (part.type === 'thinking') cost += textUnits(part.thinking);
    if (part.type === 'toolCall') cost += textUnits(JSON.stringify([part.id, part.name, part.arguments]));
  }
  if (message.role === 'system') {
    cost += textUnits(JSON.stringify([message.sections, message.toolsAdded, message.toolsRemoved]));
  }
  if (message.role === 'toolResult') cost += textUnits(message.toolName + ' ' + message.toolCallId);
  return cost;
}

export function projectChatRequest(messages, previousExchanges = null) {
  const users = [];
  for (const [index, message] of messages.entries()) {
    if (message.role === 'user') users.push(index);
  }
  const turn = (previousExchanges === null ? users.at(-1) : users[previousExchanges]) ?? messages.length;
  const required = messages.filter((message, index) => message.role === 'system' || index >= turn);
  const history = messages.slice(0, turn).filter(message => message.role !== 'system');
  let units = required.reduce((total, message) => total + requestUnits(message), 256);
  if (units > chatTextBudget) return { units };
  const keep = new Set(required);
  for (let i = history.length - 2; i >= 0; i -= 2) {
    const owner = history[i], companion = history[i + 1];
    if (owner.role !== 'user' || companion.role !== 'assistant') break;
    const cost = requestUnits(owner) + requestUnits(companion);
    if (units + cost > chatTextBudget) break;
    units += cost;
    keep.add(owner);
    keep.add(companion);
  }
  return { messages: messages.filter(message => keep.has(message)), units };
}

export function persona(profile) {
  return [
    `You are ${profile.name}, a personal companion to ${profile.owner}.`,
    profile.persona,
    'Speak naturally. Separate remembered evidence from guesses. Claim a tool action only when it returns a committed receipt.',
  ].join('\n\n');
}

export function words(text) {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
}

export function recallFacts(facts, query, limit = 3) {
  const tokens = words(query);
  return facts.map(fact => {
    const score = [...words(fact.statement + ' ' + fact.quote)]
      .filter(word => tokens.has(word)).length;
    return { fact, score };
  }).filter(row => row.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(row => row.fact);
}

export function projectHandoff(rows) {
  const selected = [];
  let remaining = 1200;
  for (const row of rows.toReversed()) {
    const cost = Buffer.byteLength(row.content) + Buffer.byteLength(row.place) + 32;
    if (cost > remaining) break;
    selected.unshift({ place: row.place, speaker: row.speaker, content: row.content, created: row.created });
    remaining -= cost;
  }
  return selected;
}
