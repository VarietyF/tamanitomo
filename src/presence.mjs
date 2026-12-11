import { randomUUID } from 'node:crypto';
import { Rejected, text } from './store.mjs';

const phases = new Set(['awake', 'asleep']);
const scopes = new Set(['private', 'public']);
const coverage = new Set(['upper', 'lower', 'full', 'accessory']);
const provenance = new Set(['owner', 'pulse', 'wake', 'winddown']);

export class Presence {
  constructor(store, { cast } = {}) {
    this.store = store;
    this.cast = cast;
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
      CREATE TABLE IF NOT EXISTS presence_confirmations (
        profile TEXT NOT NULL REFERENCES profiles(id), occurrence INTEGER NOT NULL,
        episode TEXT NOT NULL REFERENCES presence(id), PRIMARY KEY(profile,occurrence)
      ) STRICT;
    `);
    if (!store.all('PRAGMA table_info(presence)').some(row => row.name === 'duration_minutes')) {
      store.db.exec('ALTER TABLE presence ADD COLUMN duration_minutes INTEGER');
    }
    if (!store.all('PRAGMA table_info(presence)').some(row => row.name === 'people')) {
      store.db.exec("ALTER TABLE presence ADD COLUMN people TEXT NOT NULL DEFAULT '[]'");
    }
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
  confirm(profile, occurrence, current) {
    this.store.run('INSERT OR IGNORE INTO presence_confirmations VALUES (?,?,?)', profile, occurrence, current.id);
  }
  record(profile, input, { source = 'owner', expected = input.previous, key = input.key, confirm } = {}) {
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
      this.store.run(`INSERT INTO presence(id,profile,previous,source,source_key,at,phase,scope,activity,location,mood,outfit,duration_minutes,people)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, profile, expected, source, identity, this.store.clock(),
      normalized.phase, normalized.scope, normalized.activity, normalized.location, normalized.mood, JSON.stringify(normalized.outfit), normalized.durationMinutes, JSON.stringify(normalized.people));
      const saved = this.current(profile);
      if (saved.people.length) {
        if (!this.cast) throw new Rejected(422, 'Fictional characters are unavailable.');
        this.cast.record(profile, saved, saved.people);
      }
      confirm?.(saved);
      return saved;
    });
  }
}

function normalize(input) {
  if (!input || !phases.has(input.phase) || !scopes.has(input.scope) ||
      !Array.isArray(input.outfit) || input.outfit.length > 10 || new Set(input.outfit).size !== input.outfit.length ||
      input.outfit.some(id => typeof id !== 'string')) throw new Rejected(400, 'Invalid phase, setting, or outfit.');
  if (input.phase === 'asleep' && input.scope === 'public') throw new Rejected(422, 'Sleep must be recorded as private.');
  const people = input.people ?? [];
  if (!Array.isArray(people) || people.length > 3 || new Set(people).size !== people.length ||
      people.some(id => typeof id !== 'string')) throw new Rejected(400, 'Choose up to three distinct fictional characters.');
  const durationMinutes = input.durationMinutes ?? null;
  if (durationMinutes !== null && (!Number.isInteger(durationMinutes) || durationMinutes < 5 || durationMinutes > 1440)) {
    throw new Rejected(400, 'Enter an expected duration between 5 and 1,440 minutes.');
  }
  return { phase: input.phase, scope: input.scope, outfit: input.outfit, durationMinutes, people,
    activity: text(input.activity, 'Activity', 500), location: text(input.location, 'Location', 120),
    mood: text(input.mood, 'Mood', 100) };
}

function publicState(row) {
  if (!row) return null;
  const { id, previous, source, at, phase, scope, activity, location, mood, outfit, duration_minutes: durationMinutes, people } = row;
  return { id, previous, source, at, phase, scope, activity, location, mood, durationMinutes, outfit: JSON.parse(outfit), people: JSON.parse(people), fictional: true };
}

export function presenceRoutine(ledger, kind, generate, calendar) {
  return async ({ store, profile, occurrence, zone }) => {
    const current = ledger.current(profile);
    const anchor = kind === 'pulse' || kind === 'wake' ? calendar?.due(profile, occurrence) ?? null : null;
    if (kind === 'pulse' && current && !anchor) {
      if (current.at > occurrence) return { state: 'skipped', detail: 'A newer episode is already recorded.' };
      const underway = current.durationMinutes !== null && occurrence < current.at + current.durationMinutes * 60000;
      const asleep = current.phase === 'asleep' && current.durationMinutes === null;
      if (underway || asleep) {
        ledger.confirm(profile, occurrence, current);
        return { state: 'skipped', detail: 'Confirmed the existing episode without inference.' };
      }
    }
    const proposed = await generate({ profile: store.profile(profile), current, wardrobe: ledger.clothes(profile),
      kind, occurrence, zone, anchor, cast: ledger.cast?.context(profile, current, occurrence) });
    if (kind === 'wake' && proposed?.phase !== 'awake') throw new Error('Wake did not propose an awake state.');
    if (kind === 'winddown' && proposed?.phase !== 'asleep') throw new Error('Wind-down did not propose a sleep state.');
    try {
      const durationMinutes = proposed.durationMinutes ?? (proposed.phase === 'asleep' ? 480 : 45);
      const result = ledger.record(profile, { ...proposed, durationMinutes }, {
        source: kind, expected: current?.id ?? null, key: String(occurrence),
        confirm: anchor ? episode => calendar.decide(profile, anchor, proposed.anchor, episode) : undefined,
      });
      return { state: 'completed', detail: 'Recorded fictional presence ' + result.id };
    } catch (error) {
      if (error instanceof Rejected && error.status === 409) return { state: 'skipped', detail: error.message };
      throw error;
    }
  };
}
