import { randomUUID } from 'node:crypto';
import { Rejected, text } from './store.mjs';

const activeMs = 2 * 60 * 60 * 1000;

export class OffRecord {
  constructor(store, generate) {
    this.store = store;
    this.generate = generate;
    this.busy = new Set();
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS off_record (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id),
        started INTEGER NOT NULL, ended INTEGER,
        last_owner INTEGER, last_companion INTEGER,
        owner_count INTEGER NOT NULL DEFAULT 0, companion_count INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS off_record_open ON off_record(profile) WHERE ended IS NULL;
    `);
  }
  active(profile, now = this.store.clock()) {
    return this.store.one(`SELECT * FROM off_record WHERE profile=? AND ended IS NULL
      AND coalesce(last_owner,started)<=? AND coalesce(last_owner,started)>?`, profile, now, now - activeMs) ?? null;
  }
  lastOwner(profile, now) {
    return this.store.one('SELECT max(last_owner) AS recent FROM off_record WHERE profile=? AND last_owner<=?',
      profile, now).recent;
  }
  start(profile) {
    this.store.profile(profile);
    return this.store.transaction(() => {
      const now = this.store.clock();
      const active = this.active(profile, now);
      if (active) return active;
      this.store.run('UPDATE off_record SET ended=? WHERE profile=? AND ended IS NULL', now, profile);
      const id = randomUUID();
      this.store.run('INSERT INTO off_record(id,profile,started) VALUES (?,?,?)', id, profile, now);
      return this.active(profile, now);
    });
  }
  end(profile, id) {
    const row = this.store.one('SELECT * FROM off_record WHERE id=? AND profile=?', id, profile);
    if (!row) throw new Rejected(404, 'Private conversation not found.');
    if (this.busy.has(id)) throw new Rejected(409, 'Wait for the private reply before ending the conversation.');
    if (row.ended === null) this.store.run('UPDATE off_record SET ended=? WHERE id=?', this.store.clock(), id);
    return this.store.one('SELECT * FROM off_record WHERE id=?', id);
  }
  async turn(profile, id, input) {
    const scoped = this.store.profile(profile);
    const now = this.store.clock();
    if (this.active(profile, now)?.id !== id) throw new Rejected(404, 'Private conversation is closed or unavailable.');
    if (this.busy.has(id)) throw new Rejected(409, 'A private reply is already running.');
    const current = text(input.text, 'Private message', 6000);
    const history = sanitize(input.history ?? []);
    this.busy.add(id);
    try {
      this.store.run('UPDATE off_record SET last_owner=?,owner_count=owner_count+1 WHERE id=?', now, id);
      const reply = text(await this.generate({ profile: scoped, current, history }), 'Private reply', 12000);
      this.store.run('UPDATE off_record SET last_companion=?,companion_count=companion_count+1 WHERE id=?',
        this.store.clock(), id);
      return { reply };
    } finally { this.busy.delete(id); }
  }
}

function sanitize(rows) {
  if (!Array.isArray(rows) || rows.length > 10) throw new Rejected(400, 'Private history is too long.');
  let budget = 4800;
  const kept = [];
  for (const row of rows.toReversed()) {
    if (!row || !['owner', 'companion'].includes(row.speaker)) throw new Rejected(400, 'Invalid private history.');
    const content = text(row.content, 'Private history', 12000);
    const cost = Buffer.byteLength(JSON.stringify(content)) + 40;
    if (cost > budget) break;
    budget -= cost;
    kept.unshift({ speaker: row.speaker, content });
  }
  return kept;
}
