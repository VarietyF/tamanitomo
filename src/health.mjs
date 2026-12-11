import { statfs } from 'node:fs/promises';

const deliveryAge = 6 * 3600000;
const lowDisk = 10000000000;

export class HealthWatch {
  constructor(store, { directory, freeBytes = async () => {
    const disk = await statfs(directory);
    return disk.bavail * disk.bsize;
  } } = {}) {
    this.store = store;
    this.freeBytes = freeBytes;
    store.db.exec(`CREATE TABLE IF NOT EXISTS job_health (
      profile TEXT PRIMARY KEY REFERENCES profiles(id), checked INTEGER NOT NULL, findings TEXT NOT NULL
    ) STRICT;`);
  }
  read(profile) {
    this.store.profile(profile);
    const row = this.store.one('SELECT checked,findings FROM job_health WHERE profile=?', profile);
    return row ? { checked: row.checked, findings: JSON.parse(row.findings) } : { checked: null, findings: [] };
  }
  async run({ profile }) {
    const now = this.store.clock();
    const findings = [];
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
