import { randomUUID } from 'node:crypto';
import { Rejected, text } from './store.mjs';

const phases = new Set(['awake', 'asleep']);
const scopes = new Set(['private', 'public']);
const coverage = new Set(['upper', 'lower', 'full', 'accessory']);
const provenance = new Set(['owner', 'pulse', 'wake', 'winddown']);

export class Presence {
  constructor(store) {
    this.store = store;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS wardrobe (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), name TEXT NOT NULL,
        coverage TEXT NOT NULL, created INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS presence (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, profile TEXT NOT NULL REFERENCES profiles(id),
        previous TEXT REFERENCES presence(id), source TEXT NOT NULL, source_key TEXT NOT NULL,
        at INTEGER NOT NULL, phase TEXT NOT NULL, scope TEXT NOT NULL, activity TEXT NOT NULL, location TEXT NOT NULL,
        mood TEXT NOT NULL, outfit TEXT NOT NULL, UNIQUE(profile,source,source_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS presence_profile ON presence(profile,seq);
    `);
  }
  clothes(profile) {
    this.store.profile(profile);
    return this.store.all('SELECT id,name,coverage FROM wardrobe WHERE profile=? ORDER BY created,id LIMIT 100', profile);
  }
  addClothes(profile, item) {
    this.store.profile(profile);
    const name = text(item.name, 'Wardrobe item', 100);
    if (!coverage.has(item.coverage)) throw new Rejected(400, 'Choose a wardrobe coverage type.');
    const { total } = this.store.one('SELECT count(*) AS total FROM wardrobe WHERE profile=?', profile);
    if (total >= 100) throw new Rejected(409, 'The wardrobe is full.');
    const row = { id: randomUUID(), name, coverage: item.coverage };
    this.store.run('INSERT INTO wardrobe VALUES (?,?,?,?,?)', row.id, profile, name, row.coverage, this.store.clock());
    return row;
  }
  current(profile) {
    this.store.profile(profile);
    return publicState(this.store.one('SELECT * FROM presence WHERE profile=? ORDER BY seq DESC LIMIT 1', profile));
  }
  history(profile) {
    this.store.profile(profile);
    return this.store.all('SELECT * FROM presence WHERE profile=? ORDER BY seq DESC LIMIT 50', profile).map(publicState);
  }
  record(profile, input, { source = 'owner', expected = input.previous, key = input.key } = {}) {
    if (!provenance.has(source)) throw new Error('Invalid presence source.');
    const identity = text(key, 'Presence request key', 128);
    if (expected !== null && typeof expected !== 'string') throw new Rejected(400, 'Supply the previous presence ID or null.');
    const normalized = normalize(input);
    return this.store.transaction(() => {
      const current = this.current(profile);
      const old = this.store.one('SELECT * FROM presence WHERE profile=? AND source=? AND source_key=?',
        profile, source, identity);
      if (old) {
        const saved = publicState(old);
        if (saved.previous !== expected || !Object.keys(normalized).every(key => JSON.stringify(saved[key]) === JSON.stringify(normalized[key]))) {
          throw new Rejected(409, 'Presence request key already names a different state.');
        }
        return saved;
      }
      if ((current?.id ?? null) !== expected) throw new Rejected(409, 'Presence changed before this update was recorded.');
      const garments = new Map(this.clothes(profile).map(item => [item.id, item.coverage]));
      if (normalized.outfit.some(id => !garments.has(id))) throw new Rejected(400, 'Outfit contains a garment outside this wardrobe.');
      const kinds = new Set(normalized.outfit.map(id => garments.get(id)));
      if (normalized.scope === 'public' && (!kinds.has('full') && !(kinds.has('upper') && kinds.has('lower')))) {
        throw new Rejected(422, 'Public presence needs full outfit coverage.');
      }
      const id = randomUUID();
      this.store.run(`INSERT INTO presence(id,profile,previous,source,source_key,at,phase,scope,activity,location,mood,outfit)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, id, profile, expected, source, identity, this.store.clock(),
      normalized.phase, normalized.scope, normalized.activity, normalized.location, normalized.mood, JSON.stringify(normalized.outfit));
      return this.current(profile);
    });
  }
}

function normalize(input) {
  if (!input || !phases.has(input.phase) || !scopes.has(input.scope) ||
      !Array.isArray(input.outfit) || input.outfit.length > 10 || new Set(input.outfit).size !== input.outfit.length ||
      input.outfit.some(id => typeof id !== 'string')) throw new Rejected(400, 'Invalid phase, setting, or outfit.');
  if (input.phase === 'asleep' && input.scope === 'public') throw new Rejected(422, 'Sleep must be recorded as private.');
  return { phase: input.phase, scope: input.scope, outfit: input.outfit,
    activity: text(input.activity, 'Activity', 500), location: text(input.location, 'Location', 120),
    mood: text(input.mood, 'Mood', 100) };
}

function publicState(row) {
  if (!row) return null;
  const { id, previous, source, at, phase, scope, activity, location, mood, outfit } = row;
  return { id, previous, source, at, phase, scope, activity, location, mood, outfit: JSON.parse(outfit), fictional: true };
}

export function presenceRoutine(ledger, kind, generate) {
  return async ({ store, profile, occurrence, zone }) => {
    const current = ledger.current(profile);
    if (current?.phase === 'asleep' && kind === 'pulse') {
      return { state: 'skipped', detail: 'The companion is asleep.' };
    }
    const proposed = await generate({ profile: store.profile(profile), current, wardrobe: ledger.clothes(profile),
      kind, occurrence, zone });
    if (kind === 'wake' && proposed?.phase !== 'awake') throw new Error('Wake did not propose an awake state.');
    if (kind === 'winddown' && proposed?.phase !== 'asleep') throw new Error('Wind-down did not propose a sleep state.');
    try {
      const result = ledger.record(profile, proposed, { source: kind, expected: current?.id ?? null, key: String(occurrence) });
      return { state: 'completed', detail: 'Recorded fictional presence ' + result.id };
    } catch (error) {
      if (error instanceof Rejected && error.status === 409) return { state: 'skipped', detail: error.message };
      throw error;
    }
  };
}
