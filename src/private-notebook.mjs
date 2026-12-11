import { randomUUID } from 'node:crypto';
import { Rejected, text } from './store.mjs';

const interval = 3 * 86400000;

export class PrivateNotebook {
  constructor(store, available) {
    Object.assign(this, { store, available });
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS notebook_entries (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), kind TEXT NOT NULL,
        body TEXT NOT NULL, created INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS notebook_profile ON notebook_entries(profile,created);
      CREATE TABLE IF NOT EXISTS notebook_closures (
        entry TEXT PRIMARY KEY REFERENCES notebook_entries(id), status TEXT NOT NULL, reason TEXT NOT NULL,
        created INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS notebook_windows (
        profile TEXT NOT NULL REFERENCES profiles(id), occurrence INTEGER NOT NULL,
        PRIMARY KEY(profile,occurrence)
      ) STRICT;
    `);
  }
  open(profile) {
    return this.store.all(`SELECT n.id,n.kind,n.body FROM notebook_entries n WHERE profile=?
      AND NOT EXISTS (SELECT 1 FROM notebook_closures c WHERE c.entry=n.id)
      ORDER BY n.created DESC,n.rowid DESC LIMIT 4`, profile)
      .map(row => ({ ...row, body: row.body.slice(0, 160).toWellFormed() }));
  }
  handled(profile, occurrence) {
    return Boolean(this.store.one('SELECT 1 FROM notebook_windows WHERE profile=? AND occurrence=?', profile, occurrence));
  }
  context(profile, occurrence) {
    if (!this.available(profile)) return null;
    const latest = this.store.one('SELECT max(occurrence) AS at FROM notebook_windows WHERE profile=?', profile).at;
    if (latest !== null && occurrence < latest + interval) return null;
    return { entries: this.open(profile) };
  }
  save(profile, occurrence, output, context) {
    return this.store.transaction(() => {
      if (!this.context(profile, occurrence)) return { state: 'skipped', detail: 'Private notebook already checked or unavailable.' };
      if (output?.kind === 'wish' || output?.kind === 'friction') {
        const body = text(output.body, 'Notebook entry', 400).replace(/\s+/gu, ' ');
        const key = value => value.normalize('NFKC').toLowerCase();
        const open = this.store.all(`SELECT n.body FROM notebook_entries n WHERE profile=?
          AND NOT EXISTS (SELECT 1 FROM notebook_closures c WHERE c.entry=n.id)`, profile);
        if (!open.some(row => key(row.body) === key(body))) {
          this.store.run('INSERT INTO notebook_entries VALUES (?,?,?,?,?)', randomUUID(), profile, output.kind, body, this.store.clock());
        }
      } else if (output?.kind === 'close') {
        if (!context.entries.some(row => row.id === output.id) || !['done', 'dropped'].includes(output.status) ||
            !this.store.one('SELECT 1 FROM notebook_entries WHERE profile=? AND id=?', profile, output.id)) {
          throw new Rejected(422, 'Invalid private notebook revision.');
        }
        const reason = output.reason ? text(output.reason, 'Notebook reason', 200) : '';
        this.store.run('INSERT OR IGNORE INTO notebook_closures VALUES (?,?,?,?)', output.id, output.status, reason, this.store.clock());
      } else if (output?.kind !== 'rest') throw new Rejected(422, 'Invalid private notebook result.');
      this.store.run('INSERT INTO notebook_windows VALUES (?,?)', profile, occurrence);
      return { state: 'completed', detail: 'Checked private notebook.' };
    });
  }
}
