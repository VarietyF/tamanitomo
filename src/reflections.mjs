import { randomUUID } from 'node:crypto';
import { localClock } from './outbox.mjs';
import { Rejected, text } from './store.mjs';

const dayMs = 86400000;
const days = (day, offset) => new Date(Date.parse(day) + offset * dayMs).toISOString().slice(0, 10);
const sensitive = /\b(password|passphrase|api[ _-]?key|access[ _-]?token|secret[ _-]?key|recovery[ _-]?code)\b/i;

function closedMonth(today) {
  const end = today.slice(0, 7) + '-01';
  return { start: days(end, -1).slice(0, 7) + '-01', end };
}

function selectWithin(rows, remaining, sizeLimit) {
  const output = [];
  for (const row of rows) {
    if (output.length === sizeLimit) break;
    const cost = Buffer.byteLength(JSON.stringify(row)) + 2;
    if (cost > remaining) continue;
    remaining -= cost;
    output.push(row);
  }
  return output;
}

export class Reflections {
  constructor(store, generate, perspectives) {
    this.store = store;
    this.generate = generate;
    this.perspectives = perspectives;
    store.db.exec(`CREATE TABLE IF NOT EXISTS reflections (
      id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), kind TEXT NOT NULL,
      start_day TEXT NOT NULL, end_day TEXT NOT NULL, content TEXT NOT NULL, evidence TEXT NOT NULL,
      created INTEGER NOT NULL, UNIQUE(profile,kind,end_day)
    ) STRICT;`);
  }
  list(profile, kind) {
    this.store.profile(profile);
    const rows = kind
      ? this.store.all(`SELECT * FROM reflections WHERE profile=? AND kind=? ORDER BY end_day DESC LIMIT 50`, profile, kind)
      : this.store.all(`SELECT * FROM reflections WHERE profile=? ORDER BY end_day DESC,created DESC LIMIT 50`, profile);
    return rows.map(({ profile: _, evidence, ...row }) => ({ ...row, evidence: JSON.parse(evidence) }));
  }
  period(profile, kind, today, zone) {
    if (kind === 'weekly') {
      const weekday = new Date(Date.parse(today)).getUTCDay();
      const sunday = days(today, (7 - weekday) % 7);
      const end = days(sunday, 1);
      const covered = this.store.one("SELECT 1 FROM reflections WHERE profile=? AND kind='weekly' AND end_day=?",
        profile, days(end, -7));
      return { start: days(end, covered ? -7 : -14), end };
    }
    const period = closedMonth(today);
    if (kind === 'monthly') return period;
    const previous = this.store.one("SELECT max(end_day) AS end FROM reflections WHERE profile=? AND kind='story'", profile).end;
    const earliest = this.store.one(`SELECT min(m.created) AS created FROM messages m
       JOIN conversations c ON m.conversation=c.id WHERE c.profile=? AND m.speaker='owner'`, profile).created;
    if (!previous && earliest === null) return null;
    const start = previous ?? localClock(earliest, zone).day.slice(0, 7) + '-01';
    return start < period.end ? { start, end: period.end } : null;
  }
  async run(kind, { profile, occurrence, zone }) {
    if (!['weekly', 'monthly', 'story'].includes(kind)) throw new Error('Unknown reflection kind.');
    const today = localClock(occurrence, zone).day;
    const period = this.period(profile, kind, today, zone);
    if (!period || this.store.one('SELECT 1 FROM reflections WHERE profile=? AND kind=? AND end_day=?', profile, kind, period.end)) {
      return { state: 'skipped', detail: 'No unrecorded reflection period is due.' };
    }
    const diaries = this.store.all(`SELECT id,day,kind,content FROM journal
      WHERE profile=? AND day>=? AND day<? AND created<=? ORDER BY day DESC LIMIT 60`,
    profile, period.start, period.end, occurrence);
    const previous = kind === 'story' ? [] : this.store.all(`SELECT id,end_day,kind,content FROM reflections
      WHERE profile=? AND end_day>? AND end_day<=? AND created<=? AND kind IN ('weekly','monthly')
      ORDER BY end_day DESC LIMIT 12`, profile, period.start, period.end, occurrence);
    const ownerRows = this.store.all(`SELECT m.id,m.content,m.created FROM messages m
      JOIN conversations c ON c.id=m.conversation WHERE c.profile=? AND m.speaker='owner'
      AND m.created>=? AND m.created<=? ORDER BY m.seq DESC LIMIT 1500`,
    profile, Date.parse(period.start) - dayMs, occurrence);
    const evidence = [];
    const daily = new Map();
    for (const row of ownerRows) {
      const day = localClock(row.created, zone).day;
      if (day < period.start || day >= period.end || sensitive.test(row.content) || row.content.length < 20) continue;
      const count = daily.get(day) ?? 0;
      if (count >= 3) continue;
      daily.set(day, count + 1);
      evidence.push({ id: row.id, day, content: Array.from(row.content).slice(0, 400).join('') });
    }
    if (kind === 'story' && evidence.length < 12) {
      return { state: 'skipped', detail: 'This month has too few story excerpts. They can carry into a later month.' };
    }
    const notes = selectWithin([...previous, ...diaries].filter(row => !sensitive.test(row.content)).map(row => ({
      ...row, content: Array.from(row.content).slice(0, 650).join(''),
    })), 4100, 14).reverse();
    const quotes = selectWithin(evidence, 4500, 30).reverse();
    if (!notes.length && !quotes.length) return { state: 'skipped', detail: 'There is no reflection evidence for this period.' };
    const development = kind === 'weekly' ? this.perspectives?.begin(profile, quotes, occurrence) ?? null : null;
    const generated = text(await this.generate({ profile: this.store.profile(profile), kind, period, notes, quotes, development }),
      'Reflection', 4000);
    const id = randomUUID();
    return this.store.transaction(() => {
      const result = this.store.run(`INSERT INTO reflections VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(profile,kind,end_day) DO NOTHING`, id, profile, kind, period.start, period.end, generated,
      JSON.stringify([...notes, ...quotes].map(item => item.id)), this.store.clock());
      if (!result.changes) return { state: 'skipped', detail: 'The reflection period was already recorded.' };
      const draft = development?.pending();
      let detail = 'Recorded ' + kind + ' reflection ' + id;
      if (draft) {
        try {
          this.perspectives.commitLocked(profile, id, draft);
          detail += ' and its perspective revision.';
        } catch (error) {
          if (!(error instanceof Rejected && error.status === 409)) throw error;
          detail += '. The perspective or its support changed during reflection.';
        }
      }
      return { state: 'completed', detail };
    });
  }
}
