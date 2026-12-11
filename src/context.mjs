const maxHistoryUnits = 2400;

export function projectHistory(history) {
  const selected = [];
  let units = 0;
  // Retain complete owner/companion pairs and charge UTF-8 bytes conservatively.
  for (let i = history.length - 2; i >= 0; i -= 2) {
    const [owner, companion] = history.slice(i, i + 2);
    if (owner.speaker !== 'owner' || companion.speaker !== 'companion') break;
    const cost = Buffer.byteLength(owner.content) + Buffer.byteLength(companion.content) + 32;
    if (units + cost > maxHistoryUnits) break;
    units += cost;
    selected.unshift(owner, companion);
  }
  return selected;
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
