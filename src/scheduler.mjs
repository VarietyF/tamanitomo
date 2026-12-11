import { randomUUID } from 'node:crypto';
import { CronExpressionParser } from 'cron-parser';
import { Rejected, text } from './store.mjs';
import { defaultSchedules, quietSchedules } from './routine-defaults.mjs';

export class Scheduler {
  constructor(store, { handlers, modelJobs = [], maxModelRuns = 2, clock = store.clock, log = console }) {
    this.store = store;
    this.handlers = handlers;
    this.modelJobs = new Set(modelJobs);
    this.maxModelRuns = maxModelRuns;
    this.clock = clock;
    this.log = log;
    this.active = new Set();
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), kind TEXT NOT NULL,
        expression TEXT NOT NULL, zone TEXT NOT NULL, paused INTEGER NOT NULL CHECK(paused IN (0,1)),
        next_at INTEGER NOT NULL, UNIQUE(profile,kind)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS job_runs (
        id TEXT PRIMARY KEY, job TEXT NOT NULL REFERENCES jobs(id), occurrence INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('running','completed','skipped','failed','interrupted')),
        started INTEGER NOT NULL, ended INTEGER, detail TEXT, UNIQUE(job,occurrence)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS active_job_run ON job_runs(job) WHERE state='running';
      CREATE TABLE IF NOT EXISTS quiet_managed_jobs (
        job TEXT PRIMARY KEY REFERENCES jobs(id)
      ) STRICT;
    `);
  }
  upsert(profile, input) {
    this.store.profile(profile);
    const kind = text(input.kind, 'Job kind', 80);
    if (!this.handlers.has(kind)) throw new Rejected(400, 'Job kind is unavailable in this build.');
    const expression = text(input.expression, 'Cron expression', 100);
    const zone = text(input.zone, 'Timezone', 100);
    const { paused } = input;
    if (typeof paused !== 'boolean') throw new Rejected(400, 'Specify whether the job is paused.');
    let next;
    try {
      if (expression.split(/\s+/).length !== 5) throw new Error('Expected five fields');
      new Intl.DateTimeFormat('en', { timeZone: zone });
      next = nextOccurrence(expression, zone, this.clock());
    } catch { throw new Rejected(400, 'Expected a five-field cron expression and a valid timezone.'); }
    return this.store.transaction(() => this.save(profile, { kind, expression, zone, paused, next }));
  }
  save(profile, { kind, expression, zone, paused, next }) {
    const original = this.store.one('SELECT id,expression,zone FROM jobs WHERE profile=? AND kind=?', profile, kind);
    this.store.run(`INSERT INTO jobs VALUES (?,?,?,?,?,?,?) ON CONFLICT(profile,kind)
        DO UPDATE SET expression=excluded.expression,zone=excluded.zone,paused=excluded.paused,next_at=excluded.next_at`,
      randomUUID(), profile, kind, expression, zone, Number(paused), next);
    if (original && (original.expression !== expression || original.zone !== zone)) {
      this.store.run('DELETE FROM quiet_managed_jobs WHERE job=?', original.id);
    }
    return this.store.one('SELECT * FROM jobs WHERE profile=? AND kind=?', profile, kind);
  }
  seed(profile, { zone: requested, background }, setupPolicy) {
    this.store.profile(profile);
    const zone = text(requested, 'Timezone', 100);
    if (typeof background !== 'boolean') throw new Rejected(400, 'Specify whether to enable model-based routines.');
    try { new Intl.DateTimeFormat('en', { timeZone: zone }); }
    catch { throw new Rejected(400, 'Choose a valid timezone.'); }
    const now = this.clock();
    return this.store.transaction(() => {
      const policy = setupPolicy(zone);
      const managed = quietSchedules(policy);
      const existing = new Set(this.list(profile).map(row => row.kind));
      const added = [];
      for (const [kind, expression] of Object.entries(defaultSchedules(policy))) {
        if (existing.has(kind) || !this.handlers.has(kind)) continue;
        const paused = ['timeline', 'timeline_cleanup'].includes(kind) || (this.modelJobs.has(kind) && !background);
        const followsQuiet = Object.hasOwn(managed, kind);
        const jobZone = followsQuiet ? policy.zone : zone;
        const row = this.save(profile, { kind, expression, zone: jobZone, paused, next: nextOccurrence(expression, jobZone, now) });
        if (followsQuiet) this.store.run('INSERT INTO quiet_managed_jobs VALUES (?)', row.id);
        added.push(row);
      }
      return added;
    });
  }
  syncQuiet(profile, policy) {
    const schedules = quietSchedules(policy);
    for (const job of this.store.all(`SELECT j.id,j.kind,j.expression,j.zone FROM jobs j
      JOIN quiet_managed_jobs m ON m.job=j.id WHERE profile=?`, profile)) {
      const expression = schedules[job.kind];
      if (job.expression === expression && job.zone === policy.zone) continue;
      this.store.run('UPDATE jobs SET expression=?,zone=?,next_at=? WHERE id=?', expression, policy.zone,
        nextOccurrence(expression, policy.zone, this.clock()), job.id);
    }
  }
  list(profile) {
    this.store.profile(profile);
    return this.store.all('SELECT * FROM jobs WHERE profile=? ORDER BY kind', profile);
  }
  runs(profile, id) {
    if (!this.store.one('SELECT 1 FROM jobs WHERE id=? AND profile=?', id, profile)) {
      throw new Rejected(404, 'Job not found.');
    }
    return this.store.all('SELECT * FROM job_runs WHERE job=? ORDER BY occurrence DESC LIMIT 100', id);
  }
  recover() {
    this.store.run("UPDATE job_runs SET state='interrupted',ended=?,detail=? WHERE state='running'", this.clock(),
      'Process ended before the job result was recorded.');
  }
  claim(id, now) {
    return this.store.transaction(() => {
      const job = this.store.one('SELECT * FROM jobs WHERE id=? AND paused=0 AND next_at<=?', id, now);
      if (!job || !this.handlers.has(job.kind)) return;
      if (this.store.one("SELECT 1 FROM job_runs WHERE job=? AND state='running'", id)) return;
      if (this.modelJobs.has(job.kind)) {
        const running = this.store.all(`SELECT j.profile,j.kind FROM job_runs r
          JOIN jobs j ON j.id=r.job WHERE r.state='running'`).filter(row => this.modelJobs.has(row.kind));
        if (running.length >= this.maxModelRuns || running.some(row => row.profile === job.profile)) return;
      }
      const run = randomUUID();
      // Coalesce missed ticks into the latest occurrence, then advance beyond now.
      const occurrence = latestOccurrence(job, now);
      this.store.run('UPDATE jobs SET next_at=? WHERE id=?', nextOccurrence(job.expression, job.zone, now), id);
      this.store.run("INSERT INTO job_runs VALUES (?,?,?,'running',?,NULL,NULL)", run, id, occurrence, now);
      return { job, run, occurrence };
    });
  }
  pump() {
    const now = this.clock();
    for (const { id } of this.store.all('SELECT id FROM jobs WHERE paused=0 AND next_at<=? ORDER BY next_at,id', now)) {
      const claim = this.claim(id, now);
      if (!claim) continue;
      const operation = this.execute(claim).catch(() => this.log.error('Scheduled job stopped unexpectedly', { id }));
      this.active.add(operation);
      void operation.then(() => this.active.delete(operation));
    }
  }
  async drain() {
    await Promise.allSettled([...this.active]);
  }
  async tick() {
    this.pump();
    await this.drain();
  }
  async execute({ job, run, occurrence }) {
    let outcome;
    try {
      outcome = await this.handlers.get(job.kind)({ store: this.store, profile: job.profile, occurrence, zone: job.zone });
    } catch {
      this.log.error('Scheduled job failed', { job: job.id, run });
      outcome = { state: 'failed', detail: 'Job handler failed.' };
    }
    const state = ['completed', 'skipped', 'failed'].includes(outcome?.state) ? outcome.state : 'failed';
    try {
      this.store.run("UPDATE job_runs SET state=?,ended=?,detail=? WHERE id=? AND state='running'",
        state, this.clock(), String(outcome?.detail ?? '').slice(0, 1000), run);
    } catch { this.log.error('Could not settle scheduled job', { job: job.id, run }); }
  }
}

function nextOccurrence(expression, zone, after) {
  return CronExpressionParser.parse(expression, { tz: zone, currentDate: new Date(after) }).next().getTime();
}

function latestOccurrence(job, now) {
  const occurrence = CronExpressionParser.parse(job.expression, {
    tz: job.zone, currentDate: new Date(now + 1),
  }).prev().getTime();
  return Math.max(job.next_at, occurrence);
}
