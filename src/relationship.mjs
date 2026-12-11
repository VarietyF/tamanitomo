import { randomUUID } from 'node:crypto';
import { localClock } from './outbox.mjs';
import { Rejected, text } from './store.mjs';

const dayMs = 86400000;
const caps = { closeness: 6, warmth: 0.2, trust: 0.1, hurt: 0.3, irritation: 0.3 };
const temperaments = { steady: [0.7, 7, 0.7], expressive: [1.3, 14, 0.65], guarded: [1, 30, 0.5] };
const paces = { slow: 0.6, natural: 1, quick: 1.8 };
const clamp = (value, min = 0, max = 1) => Math.min(max, Math.max(min, value));
const rounded = value => Math.round(value * 1000) / 1000;

export class Relationship {
  constructor(store, offRecord) {
    this.store = store;
    this.offRecord = offRecord;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS relationship_policy (
        profile TEXT PRIMARY KEY REFERENCES profiles(id), temperament TEXT NOT NULL, pace TEXT NOT NULL,
        frame TEXT NOT NULL, connection_hours REAL NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS relationship_events (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), kind TEXT NOT NULL,
        topic TEXT NOT NULL, note TEXT NOT NULL, strength REAL NOT NULL,
        related TEXT REFERENCES relationship_events(id), created INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS relationship_event_profile ON relationship_events(profile,created);
      CREATE TABLE IF NOT EXISTS expected_absences (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), starts INTEGER NOT NULL,
        ends INTEGER NOT NULL, reason TEXT NOT NULL, created INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS contact_days (
        profile TEXT NOT NULL REFERENCES profiles(id), day TEXT NOT NULL, credit REAL NOT NULL,
        turns INTEGER NOT NULL, PRIMARY KEY(profile,day)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS relationship_meters (
        profile TEXT NOT NULL REFERENCES profiles(id), day TEXT NOT NULL, checked INTEGER NOT NULL,
        initial TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(profile,day)
      ) STRICT;
    `);
  }
  policy(profile) {
    this.store.profile(profile);
    return this.store.one('SELECT temperament,pace,frame,connection_hours FROM relationship_policy WHERE profile=?', profile)
      ?? { temperament: 'steady', pace: 'natural', frame: 'platonic', connection_hours: 30 };
  }
  configure(profile, input) {
    this.store.profile(profile);
    const { temperament, pace, frame, connectionHours } = input;
    if (!Object.hasOwn(temperaments, temperament) || !Object.hasOwn(paces, pace) || !['platonic', 'romantic'].includes(frame) ||
        !Number.isFinite(connectionHours) || connectionHours < 6 || connectionHours > 336) {
      throw new Rejected(400, 'Invalid relationship settings.');
    }
    this.store.run(`INSERT INTO relationship_policy VALUES (?,?,?,?,?) ON CONFLICT(profile)
      DO UPDATE SET temperament=excluded.temperament,pace=excluded.pace,frame=excluded.frame,
      connection_hours=excluded.connection_hours`, profile, temperament, pace, frame, connectionHours);
    return this.policy(profile);
  }
  record(profile, input) {
    this.store.profile(profile);
    const { kind, strength, related = null } = input;
    if (!['connection', 'rupture', 'repair', 'correction'].includes(kind) ||
        !Number.isFinite(strength) || strength <= 0 || strength > 1) throw new Rejected(400, 'Invalid relationship event.');
    if (kind === 'repair' || kind === 'correction') {
      const row = typeof related === 'string' && this.store.one('SELECT kind FROM relationship_events WHERE id=? AND profile=?', related, profile);
      if (!row || (kind === 'repair' && row.kind !== 'rupture') || (kind === 'correction' && row.kind === 'correction')) {
        throw new Rejected(404, 'The related relationship event was not found.');
      }
    } else if (related !== null) throw new Rejected(400, 'This event does not take a related event.');
    const topic = text(input.topic, 'Topic', 100);
    const note = text(input.note, 'Experience', 500);
    const id = randomUUID();
    this.store.run('INSERT INTO relationship_events VALUES (?,?,?,?,?,?,?,?)',
      id, profile, kind, topic, note, strength, related, this.store.clock());
    return { id, kind, topic, note, strength, related };
  }
  absence(profile, input) {
    this.store.profile(profile);
    const starts = Date.parse(input.starts);
    const ends = Date.parse(input.ends);
    if (!Number.isFinite(starts) || !Number.isFinite(ends) || ends <= starts || ends - starts > 180 * dayMs) {
      throw new Rejected(400, 'An expected absence needs a valid start and end, at most 180 days apart.');
    }
    const reason = text(input.reason, 'Reason', 200);
    const id = randomUUID();
    this.store.run('INSERT INTO expected_absences VALUES (?,?,?,?,?,?)', id, profile, starts, ends, reason, this.store.clock());
    return { id, starts, ends, reason };
  }
  read(profile) {
    return {
      policy: this.policy(profile),
      meters: this.store.all(`SELECT day,checked,data FROM relationship_meters WHERE profile=?
        ORDER BY day DESC LIMIT 30`, profile).map(row => ({ ...row, data: JSON.parse(row.data) })),
      events: this.store.all(`SELECT id,kind,topic,note,strength,related,created FROM relationship_events WHERE profile=?
        ORDER BY created DESC,rowid DESC LIMIT 50`, profile),
      absences: this.store.all(`SELECT id,starts,ends,reason FROM expected_absences WHERE profile=?
        ORDER BY starts DESC LIMIT 30`, profile),
    };
  }
  contact(profile, now, zone) {
    const rows = this.store.all(`SELECT m.created,m.content FROM messages m JOIN conversations c ON c.id=m.conversation
      WHERE c.profile=? AND m.speaker='owner' AND m.created>=? AND m.created<=? ORDER BY m.seq`,
    profile, now - 15 * dayMs, now);
    const grouped = new Map();
    for (const { created, content } of rows) {
      const { day, minute } = localClock(created, zone);
      const group = grouped.get(day) ?? { seen: new Set(), volume: 0, turns: 0, hours: new Set() };
      const key = content.toLowerCase().trim().replace(/\s+/gu, ' ');
      if (!key || group.seen.has(key)) continue;
      group.seen.add(key);
      if (key.length > 12) {
        group.volume += Math.min(key.length, 400);
        group.turns++;
        group.hours.add(Math.floor(minute / 60));
      }
      grouped.set(day, group);
    }
    for (const [day, group] of grouped) {
      const credit = Math.max(0.15, 0.45 * clamp(group.volume / 1200) + 0.35 * clamp(group.turns / 8) +
        0.20 * clamp(group.hours.size / 3));
      this.store.run(`INSERT INTO contact_days VALUES (?,?,?,?) ON CONFLICT(profile,day) DO UPDATE SET
        credit=max(credit,excluded.credit), turns=max(turns,excluded.turns)`, profile, day, credit, group.turns);
    }
    const latest = this.store.one(`SELECT max(m.created) AS created FROM messages m JOIN conversations c ON c.id=m.conversation
      WHERE c.profile=? AND m.speaker='owner' AND m.created<=?`, profile, now).created;
    const last = Math.max(latest ?? -Infinity, this.offRecord?.lastOwner(profile, now) ?? -Infinity);
    return Number.isFinite(last) ? last : null;
  }
  compute(profile, now, zone) {
    const policy = this.policy(profile);
    const [sensitivity, recovery, baselineTrust] = temperaments[policy.temperament];
    const today = localClock(now, zone).day;
    const last = this.contact(profile, now, zone);
    const gap = last === null ? null : this.unexplained(profile, last, now);
    const events = this.store.all(`SELECT * FROM relationship_events WHERE profile=? AND created<=?
      ORDER BY created,rowid`, profile, now);
    const corrected = new Set(events.filter(e => e.kind === 'correction').map(e => e.related));
    const valid = events.filter(e => !corrected.has(e.id));
    const repairs = new Map();
    for (const row of valid) if (row.kind === 'repair') repairs.set(row.related, Math.max(repairs.get(row.related) ?? 0, row.strength));
    const repetition = new Map(), trustPerDay = new Map();
    let warmth = 0.65, trust = baselineTrust, hurt = 0, irritation = 0, unsettled = false;
    for (const row of valid) {
      const decay = Math.exp(-(now - row.created) / dayMs / recovery);
      if (row.kind === 'connection') {
        warmth = clamp(warmth + 0.12 * row.strength * decay);
        const day = localClock(row.created, zone).day;
        const earned = trustPerDay.get(day) ?? 0;
        const gain = Math.min(0.02 - earned, 0.04 * row.strength);
        trustPerDay.set(day, earned + gain);
        trust = clamp(trust + gain);
      }
      if (row.kind === 'rupture') {
        const repeats = repetition.get(row.topic) ?? 0;
        repetition.set(row.topic, repeats + 1);
        const strength = row.strength * sensitivity * (1 + Math.min(2, repeats) * 0.4);
        const repaired = repairs.get(row.id) ?? 0;
        if (repaired < 0.5) unsettled = true;
        trust = clamp(trust - 0.25 * strength * (1 - 0.8 * repaired));
        warmth = clamp(warmth - 0.2 * strength * decay * (1 - 0.7 * repaired));
        hurt += 0.65 * strength * decay * (1 - 0.7 * repaired);
        irritation += 0.45 * strength * decay * (1 - 0.6 * repaired);
      }
    }
    const days = this.store.all('SELECT * FROM contact_days WHERE profile=? AND day<=? ORDER BY day', profile, today);
    const counted = days.filter(row => row.turns >= 3);
    const carriedWarmth = counted.reduce((sum, row) => sum + 0.02 * Math.exp((Date.parse(row.day) - Date.parse(today)) / dayMs / recovery), 0);
    warmth = clamp(warmth + Math.min(0.2, carriedWarmth) * (unsettled ? 0.5 : 1));
    trust = clamp(trust + (unsettled ? 0 : Math.min(0.12, counted.length * 0.004)));
    const pace = paces[policy.pace];
    const effective = days.reduce((sum, row) => sum + row.credit, 0);
    const opening = effective >= 4 ? 25 : Math.min(25, effective * 6 * pace);
    const earned = (opening + Math.max(0, effective - 4) * 1.25 * pace) *
      clamp(trust / baselineTrust * 0.6 + warmth / 0.65 * 0.4, 0.2, 1);
    const closeness = earned - clamp(hurt) * (policy.temperament === 'expressive' ? 49 : 35)
      - clamp(irritation) * 15 - Math.max(0, (gap ?? 0) - 24) / 24 * 1.2;
    return { today, gap, pace, frame: policy.frame, targets: {
      closeness: clamp(closeness, 0, 120), warmth, trust, hurt: clamp(hurt), irritation: clamp(irritation),
    } };
  }
  unexplained(profile, last, now) {
    let explained = 0;
    let through = last;
    const rows = this.store.all(`SELECT starts,ends FROM expected_absences
      WHERE profile=? AND ends>? AND starts<? AND created<=? ORDER BY starts`, profile, last, now, now);
    for (const row of rows) {
      const start = Math.max(last, through, row.starts);
      const end = Math.min(now, row.ends);
      if (end > start) { explained += end - start; through = end; }
    }
    return Math.max(0, now - last - explained) / 3600000;
  }
  run({ profile, occurrence, zone }) {
    const now = this.store.clock();
    if (occurrence > now + 3600000) return { state: 'skipped', detail: 'Future meter projection was not saved.' };
    return this.store.transaction(() => {
      const at = now;
      const { today, gap, pace, frame, targets } = this.compute(profile, at, zone);
      const prior = this.store.one(`SELECT day,data FROM relationship_meters WHERE profile=? AND day<? ORDER BY day DESC LIMIT 1`, profile, today);
      const row = this.store.one(`SELECT initial,checked,data FROM relationship_meters WHERE profile=? AND day=?`, profile, today);
      if (row?.checked > at) return { state: 'skipped', detail: 'A newer daily reading is already recorded.' };
      const initial = row ? JSON.parse(row.initial) : { ...targets, closeness: 0, warmth: 0.65, trust: targets.trust, hurt: 0, irritation: 0 };
      const start = prior ? JSON.parse(prior.data).values : initial;
      const elapsed = prior ? Math.max(1, (Date.parse(today) - Date.parse(prior.day)) / dayMs) : 1;
      const values = {};
      for (const [key, target] of Object.entries(targets)) {
        const step = caps[key] * elapsed;
        values[key] = rounded(clamp(target, start[key] - step, start[key] + step * (key === 'closeness' ? pace : 1)));
      }
      const labels = frame === 'romantic' ? ['Just Met','Friends','Chemistry','Intimacy','Bonded'] : ['Just Met','Familiar','Trusted','Confidant','Bonded'];
      const stage = [0,25,50,70,90].findLastIndex(level => values.closeness >= level);
      const acquainted = stage > 0 || Boolean(prior && JSON.parse(prior.data).acquainted) ||
        Boolean(row && JSON.parse(row.data).acquainted);
      this.store.run(`INSERT INTO relationship_meters VALUES (?,?,?,?,?) ON CONFLICT(profile,day)
        DO UPDATE SET checked=excluded.checked,data=excluded.data`, profile, today, at, JSON.stringify(initial),
      JSON.stringify({ values, targets, stage: stage === 0 && acquainted ? 'Distant' : labels[stage], acquainted, unexplainedHours: gap }));
      return { state: 'completed', detail: 'Recorded relationship meters from contact and explicit experiences.' };
    });
  }
}
