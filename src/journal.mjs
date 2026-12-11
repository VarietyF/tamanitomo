import { randomUUID } from 'node:crypto';
import { Rejected, text } from './store.mjs';

export class Journal {
  constructor(store) {
    this.store = store;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS journal (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), day TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('daily','note')), source_key TEXT NOT NULL, content TEXT NOT NULL,
        evidence TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE(profile,source_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS journal_day ON journal(profile,day,created);
      CREATE TABLE IF NOT EXISTS journal_archive (
        entry TEXT PRIMARY KEY REFERENCES journal(id), month TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS journal_archive_month ON journal_archive(month);
    `);
  }
  list(profile, day) {
    this.store.profile(profile);
    const rows = day
      ? this.store.all('SELECT * FROM journal WHERE profile=? AND day=? ORDER BY created DESC,id LIMIT 100', profile, date(day))
      : this.store.all(`SELECT * FROM journal j WHERE profile=? AND NOT EXISTS
        (SELECT 1 FROM journal_archive a WHERE a.entry=j.id) ORDER BY day DESC,created DESC,id LIMIT 100`, profile);
    return rows.map(publicEntry);
  }
  entry(profile, id) {
    const row = this.store.one('SELECT * FROM journal WHERE profile=? AND id=?', profile, id);
    if (!row) throw new Rejected(404, 'Journal entry not found.');
    return publicEntry(row);
  }
  note(profile, input) {
    this.store.profile(profile);
    return this.insert({
      profile, day: date(input.day), kind: 'note', sourceKey: 'note:' + text(input.key, 'Request key', 128),
      content: text(input.content, 'Note', 10000), evidence: [],
    });
  }
  daily({ profile, day, content, evidence }) {
    return this.insert({ profile, day: date(day), kind: 'daily', sourceKey: 'daily:' + day,
      content: text(content, 'Reflection', 4000), evidence });
  }
  findDaily(profile, day) {
    return this.store.one("SELECT id FROM journal WHERE profile=? AND kind='daily' AND day=?", profile, date(day));
  }
  insert(row) {
    return this.store.transaction(() => {
      const current = this.store.one('SELECT * FROM journal WHERE profile=? AND source_key=?', row.profile, row.sourceKey);
      if (current) {
        if (row.kind === 'note' && (current.content !== row.content || current.day !== row.day)) {
          throw new Rejected(409, 'Request key already names a different note.');
        }
        return publicEntry(current);
      }
      const id = randomUUID();
      this.store.run('INSERT INTO journal VALUES (?,?,?,?,?,?,?,?)', id, row.profile, row.day, row.kind,
        row.sourceKey, row.content, JSON.stringify(row.evidence), this.store.clock());
      return this.entry(row.profile, id);
    });
  }
}

function publicEntry(row) {
  return { id: row.id, day: row.day, kind: row.kind, content: row.content, evidence: JSON.parse(row.evidence), created: row.created };
}

function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw new Rejected(400, 'Use a valid journal date in YYYY-MM-DD format.');
  }
  return value;
}

function localDay(timestamp, zone) {
  const values = Object.fromEntries(new Intl.DateTimeFormat('en', { timeZone: zone, year: 'numeric',
    month: '2-digit', day: '2-digit' }).formatToParts(timestamp).map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export function dailyJournal(journal, generate) {
  return async ({ store, profile, occurrence, zone }) => {
    const localToday = localDay(occurrence, zone);
    const day = new Date(Date.parse(localToday) - 86400000).toISOString().slice(0, 10);
    if (journal.findDaily(profile, day)) return { state: 'skipped', detail: 'The day already has a reflection.' };
    const recent = store.all(`SELECT m.id,m.content,m.created FROM messages m JOIN conversations c
      ON c.id=m.conversation WHERE c.profile=? AND m.speaker='owner' AND m.created>=? AND m.created<?
      ORDER BY m.seq DESC LIMIT 50`, profile, occurrence - 36 * 3600000, occurrence);
    const evidence = [];
    let units = 4800;
    for (const row of recent) {
      if (localDay(row.created, zone) !== day) continue;
      const cost = Buffer.byteLength(row.content) + 60;
      if (cost > units) continue;
      units -= cost;
      evidence.unshift({ id: row.id, quote: row.content });
    }
    const content = await generate({ profile: store.profile(profile), day, evidence });
    const row = journal.daily({ profile, day, content, evidence: evidence.map(item => item.id) });
    return { state: 'completed', detail: 'Wrote journal entry ' + row.id };
  };
}
