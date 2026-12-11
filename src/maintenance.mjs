const hours = 60 * 60 * 1000;

export function createMaintenance() {
  return new Map([['rollover', rollover]]);
}

function rollover({ store, profile, occurrence }) {
  return store.transaction(() => {
    const last = store.one(`SELECT max(m.created) AS created FROM messages m
      JOIN conversations c ON m.conversation=c.id
      WHERE c.profile=? AND m.speaker='owner'`, profile)?.created;
    if (last !== null && last !== undefined && last >= occurrence - 2 * hours) {
      return { state: 'skipped', detail: 'The owner wrote within the last two hours.' };
    }
    const closed = store.run(`UPDATE conversations AS c SET closed=?
      WHERE profile=? AND closed IS NULL AND created<=?
      AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.conversation=c.id AND o.state IN ('queued','running'))`,
    occurrence, profile, occurrence);
    return closed.changes
      ? { state: 'completed', detail: `Closed ${closed.changes} idle conversation(s). History was kept.` }
      : { state: 'skipped', detail: 'There were no idle conversations to close.' };
  });
}
