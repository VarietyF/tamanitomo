import { randomUUID } from 'node:crypto';
import { Rejected, text } from './store.mjs';

const settleMs = 20 * 60 * 1000;
const maxAgeMs = 3 * 24 * 60 * 60 * 1000;
const evidenceBudget = 4800;
const limit = 30;

export class Checkin {
  constructor(store, propose) {
    this.store = store;
    this.propose = propose;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS checkin_progress (
        profile TEXT PRIMARY KEY REFERENCES profiles(id), through INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS held_facts (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), evidence TEXT NOT NULL REFERENCES messages(id),
        statement TEXT NOT NULL, quote TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','accepted','dismissed')),
        fact TEXT REFERENCES facts(id), created INTEGER NOT NULL,
        UNIQUE(profile,evidence,statement,quote)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS held_facts_review ON held_facts(profile,status,created);
    `);
  }
  batch(profile, now) {
    this.store.profile(profile);
    const latest = this.store.one(`SELECT max(max(m.created,coalesce(o.ended,m.created))) AS latest,
      max(o.state IN ('queued','running')) AS busy
      FROM messages m JOIN conversations c ON c.id=m.conversation JOIN operations o ON o.id=m.operation
      WHERE c.profile=? AND m.speaker='owner'`, profile);
    if (latest.latest === null || latest.busy || latest.latest > now - settleMs) return null;
    const through = this.store.one('SELECT through FROM checkin_progress WHERE profile=?', profile)?.through ?? 0;
    const rows = this.store.all(`SELECT m.seq,m.id,m.content FROM messages m JOIN conversations c ON c.id=m.conversation
      WHERE c.profile=? AND m.speaker='owner' AND m.seq>? AND m.created>=? ORDER BY m.seq LIMIT ?`,
      profile, through, now - maxAgeMs, limit);
    let used = 0;
    const evidence = [];
    let end = through;
    for (const row of rows) {
      const excerpt = Array.from(row.content).slice(0, 900).join('');
      const item = { id: row.id, excerpt };
      const size = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (used + size > evidenceBudget && evidence.length) break;
      end = row.seq;
      evidence.push(item);
      used += size;
    }
    return evidence.length ? { through, end, evidence } : null;
  }
  async run({ profile }) {
    const batch = this.batch(profile, this.store.clock());
    if (!batch) return { state: 'skipped', detail: 'No settled owner messages to reflect on.' };
    const plan = validate(await this.propose({
      profile: this.store.profile(profile), evidence: batch.evidence,
    }), batch.evidence);
    return this.store.transaction(() => {
      const through = this.store.one('SELECT through FROM checkin_progress WHERE profile=?', profile)?.through ?? 0;
      if (through !== batch.through) return { state: 'skipped', detail: 'An overlapping reflection already covered this batch.' };
      let held = 0;
      for (const item of plan) {
        held += Number(this.store.run(`INSERT INTO held_facts VALUES (?,?,?,?,?,'pending',NULL,?)
          ON CONFLICT(profile,evidence,statement,quote) DO NOTHING`,
        randomUUID(), profile, item.evidence, item.statement, item.quote, this.store.clock()).changes);
      }
      this.store.run(`INSERT INTO checkin_progress VALUES (?,?) ON CONFLICT(profile) DO UPDATE SET through=excluded.through`,
        profile, batch.end);
      return { state: 'completed', detail: `Reviewed ${batch.evidence.length} message(s). ${held} fact(s) held for review.` };
    });
  }
  list(profile) {
    this.store.profile(profile);
    return this.store.all(`SELECT id,evidence,statement,quote,created FROM held_facts
      WHERE profile=? AND status='pending' ORDER BY created,id LIMIT 100`, profile);
  }
  review(profile, id, decision, supersedes = null) {
    if (!['accept', 'dismiss'].includes(decision)) throw new Rejected(400, 'Choose accept or dismiss.');
    return this.store.transaction(() => {
      const row = this.store.one('SELECT * FROM held_facts WHERE id=? AND profile=?', id, profile);
      if (!row) throw new Rejected(404, 'Held fact not found.');
      const status = decision === 'accept' ? 'accepted' : 'dismissed';
      if (row.status !== 'pending') {
        if (row.status !== status) throw new Rejected(409, 'This fact was already reviewed.');
        return { id, status: row.status, fact: row.fact };
      }
      const fact = decision === 'accept' ? this.store.rememberLocked({ ...row, supersedes }).id : null;
      this.store.run('UPDATE held_facts SET status=?,fact=? WHERE id=?', status, fact, id);
      return { id, status, fact };
    });
  }
}

function validate(plan, evidence) {
  if (!Array.isArray(plan) || plan.length > 12) throw new Error('Invalid check-in plan.');
  const sources = new Map(evidence.map(row => [row.id, row.excerpt]));
  return plan.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid held fact.');
    const statement = text(item.statement, 'Fact', 500);
    const quote = text(item.quote, 'Owner quote', 500);
    if (!sources.get(item.evidence)?.includes(quote)) throw new Error('A proposed fact did not quote supplied evidence.');
    return { statement, quote, evidence: item.evidence };
  });
}
