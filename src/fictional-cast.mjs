import { randomUUID } from 'node:crypto';
import { localClock } from './outbox.mjs';
import { Rejected, text } from './store.mjs';

const dayMs = 86400000;

export class FictionalCast {
  constructor(store, zoneOf = () => 'UTC') {
    this.store = store;
    this.zoneOf = zoneOf;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS fictional_people (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), request_key TEXT NOT NULL,
        name TEXT NOT NULL, name_key TEXT NOT NULL, role TEXT NOT NULL, description TEXT NOT NULL,
        cadence INTEGER NOT NULL, active INTEGER NOT NULL, created INTEGER NOT NULL, UNIQUE(profile,request_key)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS fictional_person_name ON fictional_people(profile,name_key) WHERE active=1;
      CREATE TABLE IF NOT EXISTS fictional_meetings (
        person TEXT NOT NULL REFERENCES fictional_people(id), episode TEXT NOT NULL REFERENCES presence(id),
        at INTEGER NOT NULL, PRIMARY KEY(person,episode)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS fictional_last_meeting ON fictional_meetings(person,at);
    `);
  }
  add(profile, input) {
    const key = text(input.key, 'Request key', 128);
    return this.store.transaction(() => this.addLocked(profile, 'owner:' + key, input));
  }
  addLocked(profile, key, input) {
    this.store.profile(profile);
    const name = text(input.name, 'Fictional name', 80);
    const role = text(input.role, 'Role', 120);
    const description = text(input.description, 'About the character', 300);
    const cadence = input.cadence ?? 14;
    if (![7, 14, 30].includes(cadence)) throw new Rejected(400, 'Choose weekly, fortnightly, or monthly.');
    const previous = this.store.one('SELECT * FROM fictional_people WHERE profile=? AND request_key=?', profile, key);
    if (previous) {
      if (previous.name !== name || previous.role !== role || previous.description !== description || previous.cadence !== cadence) {
        throw new Rejected(409, 'Request key already names a different character.');
      }
      return this.view(previous);
    }
    const nameKey = name.normalize('NFKC').toLowerCase();
    if (this.store.one('SELECT 1 FROM fictional_people WHERE profile=? AND name_key=? AND active=1', profile, nameKey)) {
      throw new Rejected(409, 'An active character already has this name.');
    }
    const id = randomUUID();
    this.store.run('INSERT INTO fictional_people VALUES (?,?,?,?,?,?,?,?,1,?)',
      id, profile, key, name, nameKey, role, description, cadence, this.store.clock());
    return this.view(this.store.one('SELECT * FROM fictional_people WHERE id=?', id));
  }
  view({ id, name, role, description, cadence, last_seen: lastSeen }) {
    return { id, name, role, description, cadence, lastSeen: lastSeen ?? null };
  }
  list(profile) {
    this.store.profile(profile);
    return this.store.all(`SELECT p.*, (SELECT max(at) FROM fictional_meetings WHERE person=p.id) AS last_seen
      FROM fictional_people p WHERE p.profile=? AND p.active=1 ORDER BY p.created,p.id`, profile).map(row => this.view(row));
  }
  context(profile, current, occurrence) {
    const company = new Set(current?.people ?? []);
    const zone = this.zoneOf(profile);
    const day = Date.parse(localClock(occurrence, zone).day);
    const rows = this.list(profile).filter(row => company.has(row.id) || row.lastSeen === null ||
      day - Date.parse(localClock(row.lastSeen, zone).day) >= row.cadence * dayMs);
    rows.sort((a, b) => Number(company.has(b.id)) - Number(company.has(a.id)) || (a.lastSeen ?? 0) - (b.lastSeen ?? 0));
    return rows.slice(0, 3).map(({ id, name, role, lastSeen, description }) =>
      ({ id, name, role, lastSeen, description: description.slice(0, 150) }));
  }
  record(profile, episode, people) {
    for (const id of people) {
      if (!this.store.one('SELECT 1 FROM fictional_people WHERE id=? AND profile=? AND active=1', id, profile)) {
        throw new Rejected(422, 'The episode includes an unavailable fictional character.');
      }
      this.store.run('INSERT INTO fictional_meetings VALUES (?,?,?)', id, episode.id, episode.at);
    }
  }
  retire(profile, id) {
    if (!this.store.run('UPDATE fictional_people SET active=0 WHERE profile=? AND id=?', profile, id).changes) {
      throw new Rejected(404, 'Character not found.');
    }
  }
}
