import { localClock } from './outbox.mjs';
import { Rejected } from './store.mjs';

const dayMs = 86400000;

export class Hygiene {
  constructor(store) {
    this.store = store;
  }
  run({ profile, occurrence, zone }) {
    const today = localClock(occurrence, zone).day;
    const journalCutoff = new Date(Date.parse(today) - 180 * dayMs).toISOString().slice(0, 10);
    const activityCutoff = occurrence - 7 * dayMs;
    return this.store.transaction(() => {
      const journal = this.store.run(`INSERT OR IGNORE INTO journal_archive
        SELECT id,substr(day,1,7) FROM journal WHERE profile=? AND day<?`, profile, journalCutoff);
      const older = this.store.all(`SELECT a.kind,a.occurrence FROM independent_activity a
        WHERE a.profile=? AND a.occurrence<? AND NOT EXISTS (SELECT 1 FROM activity_archive b
          WHERE b.profile=a.profile AND b.kind=a.kind AND b.occurrence=a.occurrence)`, profile, activityCutoff);
      for (const row of older) {
        this.store.run('INSERT INTO activity_archive VALUES (?,?,?,?)', profile, row.kind, row.occurrence,
          localClock(row.occurrence, zone).day.slice(0, 7));
      }
      return { state: journal.changes || older.length ? 'completed' : 'skipped',
        detail: 'Filed ' + journal.changes + ' journal entries and ' + older.length + ' activities in the monthly archive.' };
    });
  }
  list(profile, month) {
    this.store.profile(profile);
    if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Rejected(400, 'Use an archive month in YYYY-MM format.');
    if (month) {
      return {
        journal: this.store.all(`SELECT j.id,j.day,j.kind,j.content,j.evidence,j.created FROM journal_archive a
          JOIN journal j ON j.id=a.entry WHERE j.profile=? AND a.month=? ORDER BY j.day DESC,j.created DESC`, profile, month)
          .map(row => ({ ...row, evidence: JSON.parse(row.evidence) })),
        activities: this.store.all(`SELECT a.kind,a.occurrence,a.title,a.detail,a.basis FROM activity_archive b
          JOIN independent_activity a USING(profile,kind,occurrence) WHERE b.profile=? AND b.month=?
          ORDER BY a.occurrence DESC`, profile, month),
      };
    }
    return this.store.all(`SELECT month,SUM(journal) AS journal,SUM(activities) AS activities FROM (
      SELECT a.month,1 AS journal,0 AS activities FROM journal_archive a JOIN journal j ON j.id=a.entry WHERE j.profile=?
      UNION ALL SELECT month,0,1 FROM activity_archive WHERE profile=?)
      GROUP BY month ORDER BY month DESC`, profile, profile).map(row => ({ ...row }));
  }
}
