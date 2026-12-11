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
