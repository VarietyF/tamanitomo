import { statfs } from 'node:fs/promises';
import { words } from './context.mjs';

const deliveryAge = 6 * 3600000;
const lowDisk = 10000000000;
const dayMs = 86400000;

export class HealthWatch {
  constructor(store, { directory, freeBytes = async () => {
    const disk = await statfs(directory);
    return disk.bavail * disk.bsize;
  } } = {}) {
    this.store = store;
    this.freeBytes = freeBytes;
    store.db.exec(`CREATE TABLE IF NOT EXISTS job_health (
      profile TEXT PRIMARY KEY REFERENCES profiles(id), checked INTEGER NOT NULL, findings TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS recall_drills (
      profile TEXT PRIMARY KEY REFERENCES profiles(id), checked INTEGER NOT NULL, result TEXT NOT NULL
    ) STRICT;`);
  }
  read(profile) {
    this.store.profile(profile);
    const row = this.store.one('SELECT checked,findings FROM job_health WHERE profile=?', profile);
    const base = row ? { checked: row.checked, findings: JSON.parse(row.findings) } : { checked: null, findings: [] };
    return { ...base, recall: this.recallResult(profile) };
  }
  recallResult(profile) {
    const row = this.store.one('SELECT checked,result FROM recall_drills WHERE profile=?', profile);
    return row ? { checked: row.checked, ...JSON.parse(row.result) } : null;
  }
  drill(profile, now = this.store.clock()) {
    this.store.profile(profile);
    const rows = this.store.all(`SELECT m.id,m.conversation,m.created,m.content FROM messages m
      JOIN conversations c ON c.id=m.conversation WHERE c.profile=? AND m.speaker='owner' AND m.created<=?
      ORDER BY m.seq DESC LIMIT 300`, profile, now - 30 * dayMs);
    const candidates = rows.map(row => ({ row, terms: [...words(row.content)].filter(term => term.length <= 34).sort((a, b) => b.length - a.length) }))
      .filter(({ terms }) => terms.length >= 6);
    const count = Math.min(5, candidates.length);
    const misses = [];
    for (let i = 0; i < count; i++) {
      const { row, terms } = candidates[count === 1 ? 0 : Math.round(i * (candidates.length - 1) / (count - 1))];
      const hits = this.store.recallTranscript(profile, terms.slice(0, 4).join(' '));
      const found = hits.some(hit => hit.id === row.id || (hit.conversation === row.conversation &&
        Math.abs(hit.created - row.created) <= 120000 && hit.quote && row.content.includes(hit.quote)));
      if (!found) misses.push({ message: row.id, created: row.created });
    }
    const result = { sampled: count, misses, state: misses.length >= 2 ? 'attention' : count ? 'ok' : 'no_sample' };
    this.store.run(`INSERT INTO recall_drills VALUES (?,?,?) ON CONFLICT(profile)
      DO UPDATE SET checked=excluded.checked,result=excluded.result`, profile, now, JSON.stringify(result));
    return { checked: now, ...result };
  }
  async run({ profile }) {
    const now = this.store.clock();
    const findings = [];
    try {
      let recall = this.recallResult(profile);
      if (!recall || recall.checked <= now - 7 * dayMs) recall = this.drill(profile, now);
      if (recall.state === 'attention') findings.push({ kind: 'recall', count: recall.misses.length });
    } catch { findings.push({ kind: 'recall_unavailable' }); }
    const others = this.store.all(`SELECT j.kind,j.next_at,r.state,r.occurrence FROM jobs j
      LEFT JOIN job_runs r ON r.id=(
        SELECT sub.id FROM job_runs sub WHERE sub.job=j.id ORDER BY sub.occurrence DESC LIMIT 1
      )
      WHERE j.profile=? AND j.paused=0 AND j.kind<>'watch' ORDER BY j.kind`, profile);
    for (const job of others) {
      if (job.state === 'failed' || job.state === 'interrupted') {
        findings.push({ kind: 'job', job: job.kind, state: job.state });
      }
    }
    const delivery = this.store.one(`SELECT count(*) AS total FROM outbox
      WHERE profile=? AND state IN ('unknown','failed') AND created>=?`, profile, now - deliveryAge);
    if (delivery.total) findings.push({ kind: 'delivery', count: delivery.total });
    try {
      if (await this.freeBytes() < lowDisk) findings.push({ kind: 'low_disk' });
    } catch { findings.push({ kind: 'disk_unavailable' }); }
    this.store.run(`INSERT INTO job_health VALUES (?,?,?) ON CONFLICT(profile)
      DO UPDATE SET checked=excluded.checked,findings=excluded.findings`, profile, now, JSON.stringify(findings));
    return findings.length
      ? { state: 'completed', detail: `Recorded ${findings.length} health finding(s).` }
      : { state: 'completed', detail: 'Health checks are clear.' };
  }
}
