import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { Rejected, text } from './store.mjs';

const activeMs = 2 * 60 * 60 * 1000;

export class OffRecord {
  constructor(store, generate, { available = () => true } = {}) {
    this.store = store;
    this.generate = generate;
    this.available = available;
    this.tokenKey = randomBytes(32);
    this.busy = new Set();
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS off_record (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id),
        started INTEGER NOT NULL, ended INTEGER,
        last_owner INTEGER, last_companion INTEGER,
        owner_count INTEGER NOT NULL DEFAULT 0, companion_count INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS off_record_open ON off_record(profile) WHERE ended IS NULL;
      CREATE TABLE IF NOT EXISTS off_record_kept (
        stretch TEXT PRIMARY KEY REFERENCES off_record(id), speaker TEXT NOT NULL CHECK(speaker IN ('owner','companion')),
        line TEXT NOT NULL, kept INTEGER NOT NULL
      ) STRICT;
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
  awareness(profile, now) {
    const row = this.store.one(`SELECT last_owner,ended FROM off_record
      WHERE profile=? AND last_owner<=? AND last_owner>? ORDER BY last_owner DESC LIMIT 1`,
    profile, now, now - 86400000);
    if (!row) return null;
    return {
      status: row.ended !== null || row.last_owner <= now - activeMs ? 'recent' : 'active',
      lastAt: row.last_owner,
    };
  }
  start(profile) {
    this.store.profile(profile);
    if (!this.available(profile)) throw new Rejected(503, 'Private chat requires a loopback-only model plan.');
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
    if (!this.available(profile)) throw new Rejected(503, 'Private chat requires a loopback-only model plan.');
    const current = text(input.text, 'Private message', 6000);
    const history = sanitize(input.history ?? []);
    this.busy.add(id);
    try {
      this.store.run('UPDATE off_record SET last_owner=?,owner_count=owner_count+1 WHERE id=?', now, id);
      const reply = text(await this.generate({ profile: scoped, current, history }), 'Private reply', 12000);
      this.store.run('UPDATE off_record SET last_companion=?,companion_count=companion_count+1 WHERE id=?',
        this.store.clock(), id);
      const keepable = this.store.one('SELECT 1 FROM off_record_kept WHERE stretch=?', id) ? [] :
        [...this.candidates(profile, id, 'owner', current), ...this.candidates(profile, id, 'companion', reply)];
      return { reply, keepable };
    } finally { this.busy.delete(id); }
  }
  token(profile, id, speaker, line) {
    return createHmac('sha256', this.tokenKey).update(JSON.stringify([profile, id, speaker, line])).digest();
  }
  candidates(profile, id, speaker, value) {
    const lines = [...new Set(value.split(/\r?\n|\r|\u2028|\u2029/u).map(line => line.trim()))]
      .filter(line => line.length > 0 && line.length <= 320).slice(0, 8);
    return lines.map(line => ({ speaker, line, token: this.token(profile, id, speaker, line).toString('hex') }));
  }
  keep(profile, id, input) {
    if (this.active(profile)?.id !== id) throw new Rejected(404, 'Private conversation is closed or unavailable.');
    const { speaker, token } = input;
    const line = text(input.line, 'Private line', 320);
    if (!['owner', 'companion'].includes(speaker) || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token) ||
        !timingSafeEqual(this.token(profile, id, speaker, line), Buffer.from(token, 'hex'))) {
      throw new Rejected(400, 'Choose a line from this private exchange.');
    }
    return this.store.transaction(() => {
      const saved = this.store.one('SELECT * FROM off_record_kept WHERE stretch=?', id);
      if (saved) {
        if (saved.speaker !== speaker || saved.line !== line) throw new Rejected(409, 'One line is already kept from this exchange.');
        return saved;
      }
      this.store.run('INSERT INTO off_record_kept VALUES (?,?,?,?)', id, speaker, line, this.store.clock());
      return this.store.one('SELECT * FROM off_record_kept WHERE stretch=?', id);
    });
  }
  kept(profile) {
    this.store.profile(profile);
    return this.store.all(`SELECT k.stretch,k.speaker,k.line,k.kept FROM off_record_kept k JOIN off_record o
      ON o.id=k.stretch WHERE o.profile=? ORDER BY k.kept DESC LIMIT 50`, profile);
  }
  forget(profile, id) {
    if (!this.store.one('SELECT 1 FROM off_record WHERE id=? AND profile=?', id, profile)) {
      throw new Rejected(404, 'Private conversation not found.');
    }
    this.store.run('DELETE FROM off_record_kept WHERE stretch=?', id);
    return { ok: true };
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
