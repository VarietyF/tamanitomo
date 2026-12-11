import { randomUUID } from 'node:crypto';
import { Rejected, text } from './store.mjs';

const hour = 3600000;
const recentWindow = 45 * 60 * 1000;

export function localClock(timestamp, zone) {
  const values = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(timestamp).map(({ type, value }) => [type, value]));
  return { day: `${values.year}-${values.month}-${values.day}`, minute: Number(values.hour) * 60 + Number(values.minute) };
}

function minute(value) {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new Rejected(400, 'Quiet hours use HH:MM.');
  }
  const [h, m] = value.split(':').map(Number);
  return h * 60 + m;
}

function isQuiet(now, start, end) {
  if (start === end) return false;
  return start < end ? now >= start && now < end : now >= start || now < end;
}

export class Outbox {
  constructor(store, { transports = new Map(), offRecord, sleepState, clock = store.clock, onPolicyChange = () => {} } = {}) {
    this.store = store;
    this.transports = transports;
    this.offRecord = offRecord;
    this.sleepState = sleepState;
    this.clock = clock;
    this.onPolicyChange = onPolicyChange;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS outreach_policy (
        profile TEXT PRIMARY KEY REFERENCES profiles(id), enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
        cap INTEGER NOT NULL, zone TEXT NOT NULL, quiet_start INTEGER NOT NULL, quiet_end INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), request_key TEXT NOT NULL,
        target TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL,
        available INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('queued','expired','sending','sent','failed','unknown')),
        local_day TEXT, detail TEXT, UNIQUE(profile,request_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS outbox_due ON outbox(profile,state,available,created);
      CREATE UNIQUE INDEX IF NOT EXISTS active_send ON outbox(profile) WHERE state='sending';
    `);
    if (!store.all('PRAGMA table_info(outreach_policy)').some(row => row.name === 'adaptive')) {
      store.db.exec('ALTER TABLE outreach_policy ADD COLUMN adaptive INTEGER NOT NULL DEFAULT 0 CHECK(adaptive IN (0,1));');
    }
  }
  policy(profile) {
    this.store.profile(profile);
    return this.store.one('SELECT profile,enabled,cap,zone,quiet_start,quiet_end,adaptive FROM outreach_policy WHERE profile=?', profile)
      ?? { profile, enabled: 0, cap: 3, zone: 'UTC', quiet_start: 23 * 60, quiet_end: 8 * 60, adaptive: 0 };
  }
  configure(profile, settings) {
    this.store.profile(profile);
    const { enabled, cap, zone, quietStart, quietEnd } = settings;
    if (typeof enabled !== 'boolean' || !Number.isSafeInteger(cap) || cap < 0 || cap > 10000 || typeof zone !== 'string') {
      throw new Rejected(400, 'Specify an outreach switch, a nonnegative daily cap, and a timezone.');
    }
    if (settings.adaptive !== undefined && typeof settings.adaptive !== 'boolean') {
      throw new Rejected(400, 'Adaptive quiet hours must be on or off.');
    }
    const adaptive = settings.adaptive ?? Boolean(this.policy(profile).adaptive);
    try { localClock(this.clock(), zone); }
    catch { throw new Rejected(400, 'Invalid timezone.'); }
    return this.store.transaction(() => {
      this.store.run(`INSERT INTO outreach_policy(profile,enabled,cap,zone,quiet_start,quiet_end,adaptive) VALUES (?,?,?,?,?,?,?) ON CONFLICT(profile)
        DO UPDATE SET enabled=excluded.enabled,cap=excluded.cap,zone=excluded.zone,
        quiet_start=excluded.quiet_start,quiet_end=excluded.quiet_end,adaptive=excluded.adaptive`,
      profile, Number(enabled), cap, zone, minute(quietStart), minute(quietEnd), Number(adaptive));
      return this.policyChanged(profile);
    });
  }
  initializePolicy(profile, zone) {
    this.store.run('INSERT OR IGNORE INTO outreach_policy VALUES (?,0,3,?,?,?,0)', profile, zone, 23 * 60, 8 * 60);
    return this.policy(profile);
  }
  policyChanged(profile) {
    const policy = this.policy(profile);
    this.onPolicyChange(profile, policy);
    return policy;
  }
  queue(profile, input) {
    return this.store.transaction(() => this.queueLocked(profile, input));
  }
  queueLocked(profile, input) {
    this.store.profile(profile);
    const request = text(input.key, 'Request key', 128);
    const target = text(input.target, 'Target', 100);
    const body = text(input.body, 'Message', 2000);
    if (!this.transports.has(target)) throw new Rejected(400, 'That delivery target is unavailable.');
    const row = this.store.one('SELECT * FROM outbox WHERE profile=? AND request_key=?', profile, request);
    if (row) {
      if (row.target !== target || row.body !== body) throw new Rejected(409, 'Request key already names a different message.');
      return row;
    }
    const now = this.clock();
    const notBefore = input.notBefore ?? now;
    const ttl = input.ttlHours ?? 24;
    if (!Number.isSafeInteger(notBefore) || !Number.isSafeInteger(ttl) || ttl < 1 || ttl > 168 || notBefore >= now + ttl * hour) {
      throw new Rejected(400, 'Invalid delivery window.');
    }
    const id = randomUUID();
    this.store.run("INSERT INTO outbox VALUES (?,?,?,?,?,?,?,?,'queued',NULL,NULL)",
      id, profile, request, target, body, now, now + ttl * hour, notBefore);
    return this.store.one('SELECT * FROM outbox WHERE id=?', id);
  }
  list(profile) {
    this.store.profile(profile);
    return this.store.all('SELECT * FROM outbox WHERE profile=? ORDER BY created DESC,rowid DESC LIMIT 100', profile);
  }
  recover() {
    this.store.run("UPDATE outbox SET state='unknown',detail='Service stopped after reserving a delivery slot.' WHERE state='sending'");
  }
  reserve(profile, now) {
    return this.store.transaction(() => {
      this.store.run("UPDATE outbox SET state='expired' WHERE profile=? AND state='queued' AND expires<=?", profile, now);
      const policy = this.policy(profile);
      if (this.offRecord?.active(profile, now)?.last_owner != null) return;
      const sleep = policy.enabled ? this.sleepState?.(profile, now) : null;
      if (sleep?.asleep) return;
      if (!policy.enabled || this.store.one("SELECT 1 FROM outbox WHERE profile=? AND state='sending'", profile)) return;
      const { day, minute: current } = localClock(now, policy.zone);
      if (isQuiet(current, policy.quiet_start, policy.quiet_end)) {
        const last = this.store.one(`SELECT max(m.created) AS created FROM messages m
          JOIN conversations c ON m.conversation=c.id WHERE c.profile=? AND m.speaker='owner'`, profile)?.created;
        const contact = Math.max(last ?? -Infinity, this.offRecord?.lastOwner(profile, now) ?? -Infinity);
        const wake = sleep && now - sleep.since >= 10 * 60000 && now - sleep.since <= 3 * hour &&
          (policy.quiet_end - current + 1440) % 1440 <= 180 &&
          (policy.quiet_end - localClock(sleep.since, policy.zone).minute + 1440) % 1440 <= 180;
        if ((contact < now - recentWindow || contact > now) && !wake) return;
      }
      if (policy.cap > 0) {
        const used = this.store.one('SELECT count(*) AS count FROM outbox WHERE profile=? AND local_day=?', profile, day).count;
        if (used >= policy.cap) return;
      }
      const row = this.store.one(`SELECT * FROM outbox WHERE profile=? AND state='queued'
        AND available<=? AND expires>? ORDER BY created,rowid LIMIT 1`, profile, now, now);
      if (!row || !this.transports.has(row.target)) return;
      this.store.run("UPDATE outbox SET state='sending',local_day=? WHERE id=?", day, row.id);
      return row;
    });
  }
  async dispatch(profile) {
    const row = this.reserve(profile, this.clock());
    if (!row) return { state: 'skipped', detail: 'No eligible delivery.' };
    let outcome = 'unknown';
    try {
      const result = await this.transports.get(row.target)({ id: row.id, profile, text: row.body });
      if (result === 'sent' || result === 'failed') outcome = result;
    } catch { /* An uncertain transport call is never automatically repeated. */ }
    this.store.run("UPDATE outbox SET state=?,detail=? WHERE id=? AND state='sending'",
      outcome, outcome === 'unknown' ? 'Transport did not confirm delivery.' : null, row.id);
    return { state: outcome === 'sent' ? 'completed' : 'failed', detail: 'Delivery result: ' + outcome };
  }
}
