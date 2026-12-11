import { randomUUID } from 'node:crypto';
import { localClock } from './outbox.mjs';
import { Rejected, text } from './store.mjs';

const dayMs = 86400000;
function minute(value) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new Rejected(400, 'Use an HH:MM local time.');
  const [hour, mins] = value.split(':').map(Number);
  return hour * 60 + mins;
}
function date(value) {
  const ms = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) throw new Rejected(400, 'Choose a valid date.');
  return ms;
}

export class LifeCalendar {
  constructor(store, zoneOf) {
    Object.assign(this, { store, zoneOf });
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS fictional_anchors (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), request_key TEXT NOT NULL,
        weekday INTEGER NOT NULL, start_minute INTEGER NOT NULL, end_minute INTEGER NOT NULL,
        activity TEXT NOT NULL, location TEXT NOT NULL, active INTEGER NOT NULL, started INTEGER NOT NULL,
        UNIQUE(profile,request_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS fictional_anchor_day ON fictional_anchors(profile,weekday,active,start_minute);
      CREATE TABLE IF NOT EXISTS fictional_anchor_decisions (
        anchor TEXT NOT NULL REFERENCES fictional_anchors(id), day TEXT NOT NULL, decision TEXT NOT NULL,
        reason TEXT NOT NULL, episode TEXT NOT NULL REFERENCES presence(id), created INTEGER NOT NULL,
        PRIMARY KEY(anchor,day)
      ) STRICT;
    `);
  }
  add(profile, input) {
    this.store.profile(profile);
    const key = text(input.key, 'Request key', 128);
    const activity = text(input.activity, 'Activity', 120);
    const location = text(input.location, 'Location', 160);
    const start = minute(input.start), end = minute(input.end);
    if (!Number.isInteger(input.weekday) || input.weekday < 0 || input.weekday > 6 || start >= end) {
      throw new Rejected(400, 'Choose a weekday and an end time after the start.');
    }
    return this.store.transaction(() => {
      const row = this.store.one('SELECT * FROM fictional_anchors WHERE profile=? AND request_key=?', profile, key);
      if (row) {
        if (row.weekday !== input.weekday || row.activity !== activity || row.location !== location ||
            row.start_minute !== start || row.end_minute !== end) throw new Rejected(409, 'Request key already names a different commitment.');
        return row;
      }
      if (this.store.one(`SELECT 1 FROM fictional_anchors WHERE profile=? AND weekday=? AND active=1
        AND start_minute<? AND end_minute>?`, profile, input.weekday, end, start)) {
        throw new Rejected(409, 'That time overlaps another commitment.');
      }
      const id = randomUUID();
      this.store.run('INSERT INTO fictional_anchors VALUES (?,?,?,?,?,?,?,?,1,?)',
        id, profile, key, input.weekday, start, end, activity, location, this.store.clock());
      return this.store.one('SELECT * FROM fictional_anchors WHERE id=?', id);
    });
  }
  retire(profile, id) {
    if (!this.store.run('UPDATE fictional_anchors SET active=0 WHERE profile=? AND id=?', profile, id).changes) {
      throw new Rejected(404, 'Commitment not found.');
    }
  }
  list(profile) {
    this.store.profile(profile);
    return this.store.all(`SELECT id,weekday,start_minute,end_minute,activity,location FROM fictional_anchors
      WHERE profile=? AND active=1 ORDER BY weekday,start_minute`, profile);
  }
  week(profile, first) {
    const zone = this.zoneOf(profile);
    const start = date(first ?? localClock(this.store.clock(), zone).day);
    const anchors = this.list(profile);
    const rows = this.store.all(`SELECT a.id AS anchor,a.weekday,a.start_minute,a.end_minute,a.activity,a.location,
      d.day,d.decision,d.reason,d.episode FROM fictional_anchor_decisions d JOIN fictional_anchors a ON a.id=d.anchor
      WHERE a.profile=? AND d.day BETWEEN ? AND ?`, profile, new Date(start).toISOString().slice(0, 10),
    new Date(start + 6 * dayMs).toISOString().slice(0, 10));
    const days = Array.from({ length: 7 }, (_, index) => {
      const when = new Date(start + index * dayMs);
      const day = when.toISOString().slice(0, 10);
      const decisions = rows.filter(row => row.day === day);
      return { day, commitments: [...anchors.filter(row => row.weekday === when.getUTCDay() && !decisions.some(item => item.anchor === row.id)), ...decisions]
        .sort((a, b) => a.start_minute - b.start_minute) };
    });
    return { zone, anchors, days };
  }
  due(profile, occurrence) {
    const { day, minute: current } = localClock(occurrence, this.zoneOf(profile));
    const weekday = new Date(date(day)).getUTCDay();
    const row = this.store.one(`SELECT a.id,a.activity,a.location,a.start_minute,a.end_minute FROM fictional_anchors a
      WHERE a.profile=? AND a.weekday=? AND a.active=1 AND a.start_minute<=? AND a.end_minute>?
      AND NOT EXISTS (SELECT 1 FROM fictional_anchor_decisions d WHERE d.anchor=a.id AND d.day=?)`,
    profile, weekday, current, current, day);
    return row && { ...row, day, remaining: row.end_minute - current };
  }
  decide(profile, expected, proposed, episode) {
    if (proposed?.id !== expected.id || !['follow', 'defer'].includes(proposed.decision)) {
      throw new Rejected(422, 'The episode must address the due fictional commitment.');
    }
    const current = this.store.one('SELECT active FROM fictional_anchors WHERE profile=? AND id=?', profile, expected.id);
    if (!current?.active || this.store.one('SELECT 1 FROM fictional_anchor_decisions WHERE anchor=? AND day=?', expected.id, expected.day)) {
      throw new Rejected(409, 'The commitment changed before this decision was recorded.');
    }
    if (proposed.decision === 'follow' && (episode.phase !== 'awake' ||
        episode.activity !== expected.activity || episode.location !== expected.location)) {
      throw new Rejected(422, 'A followed commitment must match the new episode’s activity and location.');
    }
    const reason = proposed.decision === 'defer' ? text(proposed.reason, 'Reason for deferring', 300) : '';
    this.store.run('INSERT INTO fictional_anchor_decisions VALUES (?,?,?,?,?,?)',
      expected.id, expected.day, proposed.decision, reason, episode.id, this.store.clock());
  }
}
