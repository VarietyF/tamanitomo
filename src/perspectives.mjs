import { randomUUID } from 'node:crypto';
import { words } from './context.mjs';
import { Rejected, text } from './store.mjs';

const changes = ['new', 'nuance', 'supersede', 'withdraw', 'tension', 'unchanged'];
const uncertainties = ['provisional', 'uncertain', 'mixed', 'settled', 'unknown'];

export class Perspectives {
  constructor(store) {
    this.store = store;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS perspective_encounters (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), kind TEXT NOT NULL, source TEXT NOT NULL,
        excerpt TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE(profile,kind,source)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS encounter_support (
        seq INTEGER PRIMARY KEY, encounter TEXT NOT NULL REFERENCES perspective_encounters(id),
        status TEXT NOT NULL, reason TEXT NOT NULL, created INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS encounter_support_latest ON encounter_support(encounter,seq);
      CREATE TABLE IF NOT EXISTS interpretations (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), body TEXT NOT NULL, created INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS interpretation_sources (
        interpretation TEXT NOT NULL REFERENCES interpretations(id), encounter TEXT NOT NULL REFERENCES perspective_encounters(id),
        PRIMARY KEY(interpretation,encounter)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS perspectives (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), subject TEXT NOT NULL, subject_key TEXT NOT NULL,
        UNIQUE(profile,subject_key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS perspective_revisions (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, perspective TEXT NOT NULL REFERENCES perspectives(id), prior TEXT,
        change TEXT NOT NULL, position TEXT NOT NULL, reasons TEXT NOT NULL, uncertainty TEXT NOT NULL, reason TEXT NOT NULL,
        interpretation TEXT NOT NULL REFERENCES interpretations(id), reflection TEXT NOT NULL REFERENCES reflections(id), created INTEGER NOT NULL,
        UNIQUE(reflection)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS perspective_latest ON perspective_revisions(perspective,seq);
    `);
  }
  current(profile, includeWithdrawn = false) {
    return this.store.all(`SELECT p.id,p.subject,r.id AS revision,r.change,r.position,r.reasons,r.uncertainty,r.created
      FROM perspectives p JOIN perspective_revisions r ON r.seq=(
        SELECT max(seq) FROM perspective_revisions WHERE perspective=p.id)
      WHERE p.profile=? AND (?=1 OR r.change<>'withdraw') ORDER BY r.seq DESC LIMIT 50`, profile, Number(includeWithdrawn))
      .map(row => ({ ...row, reasons: JSON.parse(row.reasons), supported: this.supported(row.revision) }));
  }
  supported(revision) {
    return Boolean(this.store.one(`SELECT 1 FROM perspective_revisions r JOIN interpretation_sources i ON r.interpretation=i.interpretation
      WHERE r.id=? AND coalesce((SELECT s.status FROM encounter_support s WHERE s.encounter=i.encounter ORDER BY s.seq DESC LIMIT 1),'available')='available'`,
    revision));
  }
  history(profile, id) {
    if (!this.store.one('SELECT 1 FROM perspectives WHERE profile=? AND id=?', profile, id)) throw new Rejected(404, 'Perspective not found.');
    return this.store.all(`SELECT r.id,r.prior,r.change,r.position,r.reasons,r.uncertainty,r.reason,r.created,r.interpretation,
      r.reflection,i.body FROM perspective_revisions r JOIN interpretations i ON i.id=r.interpretation
      WHERE r.perspective=? ORDER BY r.seq DESC LIMIT 50`, id).map(row => (
      { ...row, reasons: JSON.parse(row.reasons), encounters: this.store.all(`SELECT e.id,e.kind,e.source,e.excerpt,
        coalesce((SELECT s.status FROM encounter_support s WHERE s.encounter=e.id ORDER BY s.seq DESC LIMIT 1),'available') AS support
        FROM interpretation_sources i JOIN perspective_encounters e ON e.id=i.encounter WHERE i.interpretation=? ORDER BY e.id`, row.interpretation) }
    ));
  }
  markSupport(profile, id, status, comment) {
    if (!['available', 'corrected', 'unavailable'].includes(status)) throw new Rejected(400, 'Choose a support status.');
    const reason = text(comment, 'Support reason', 300);
    return this.store.transaction(() => {
      if (!this.store.one('SELECT 1 FROM perspective_encounters WHERE profile=? AND id=?', profile, id)) {
        throw new Rejected(404, 'Encounter not found.');
      }
      const last = this.store.one('SELECT status,reason FROM encounter_support WHERE encounter=? ORDER BY seq DESC LIMIT 1', id);
      if (last?.status === status && last.reason === reason) return { id, status };
      this.store.run('INSERT INTO encounter_support(encounter,status,reason,created) VALUES (?,?,?,?)', id, status, reason, this.store.clock());
      return { id, status };
    });
  }
  context(profile, query) {
    const terms = words(query);
    if (!terms.size) return [];
    let left = 1050;
    const matches = this.current(profile).filter(row => row.supported).map(row => ({
      row, score: [...words(row.subject + ' ' + row.position)].filter(term => terms.has(term)).length,
    })).filter(row => row.score > 0).sort((a, b) => b.score - a.score);
    const out = [];
    for (const { row } of matches) {
      const item = { subject: row.subject, position: row.position, uncertainty: row.uncertainty };
      const length = Buffer.byteLength(JSON.stringify(item));
      if (length > left) continue;
      out.push(item);
      left -= length;
      if (out.length >= 2) break;
    }
    return out;
  }
  begin(profile, quotes, occurrence) {
    const episodes = this.store.all(`SELECT id,activity,location,mood FROM presence WHERE profile=? AND at BETWEEN ? AND ?
      ORDER BY seq DESC LIMIT 2`, profile, occurrence - 7 * 86400000, occurrence);
    const sources = [...quotes.slice(-8).map(row => ({ id: row.id, kind: 'human_words', excerpt: row.content })),
      ...episodes.map(row => ({ id: row.id, kind: 'fictional_episode', excerpt: [row.activity, row.location, row.mood].join(' · ') }))];
    const current = this.current(profile).slice(0, 4).map(({ id, subject, revision, uncertainty, position, supported }) =>
      ({ id, subject, revision, uncertainty, supported, position: position.slice(0, 300).toWellFormed() }));
    if (!sources.length) return null;
    let draft;
    return {
      sources: sources.map(({ id, kind, excerpt }) => ({ id, kind, ...(kind === 'human_words' ? {} : { excerpt }) })),
      current,
      propose: input => {
        if (draft) throw new Rejected(409, 'One perspective proposal per reflection.');
        draft = this.prepare(sources, current, input);
        return { status: 'proposed', subject: draft.subject, change: draft.change };
      },
      pending: () => draft,
    };
  }
  prepare(sources, current, input) {
    const { change = 'new', uncertainty, sourceIds } = input;
    if (!changes.includes(change) || !uncertainties.includes(uncertainty) ||
      !Array.isArray(sourceIds) || !sourceIds.length || sourceIds.length > 4 ||
      !Array.isArray(input.reasons) || !input.reasons.length || input.reasons.length > 4) {
      throw new Rejected(422, 'A proposal needs sources, reasons, a change type, and acknowledged uncertainty.');
    }
    const selected = [...new Set(sourceIds)].map(id => sources.find(row => row.id === id));
    if (selected.some(row => !row)) throw new Rejected(422, 'Use only source IDs supplied for this reflection.');
    const earlier = current.find(row => row.id === input.id && row.revision === input.prior);
    if (change !== 'new' && !earlier) throw new Rejected(409, 'Choose the exact current revision to revise.');
    if (change === 'new' && (input.id != null || input.prior != null)) throw new Rejected(422, 'A new perspective cannot revise an earlier one.');
    const subject = earlier?.subject ?? text(input.subject, 'Perspective subject', 160);
    return {
      subject, id: earlier?.id, prior: earlier?.revision, change, uncertainty, sources: selected,
      position: text(input.position, 'Position', 1000), reasons: input.reasons.map(reason => text(reason, 'Reason', 300)),
      reason: earlier ? text(input.reason, 'Reason for revision', 300) : '',
      interpretation: text(input.interpretation, 'Interpretation', 800),
    };
  }
  commitLocked(profile, reflection, proposed) {
    const subjectKey = proposed.subject.normalize('NFKC').toLowerCase();
    const latest = this.store.one(`SELECT p.id,r.id AS revision,r.change FROM perspectives p LEFT JOIN perspective_revisions r
      ON r.seq=(SELECT max(seq) FROM perspective_revisions WHERE perspective=p.id)
      WHERE p.profile=? AND p.subject_key=?`, profile, subjectKey);
    if (proposed.change === 'new' ? latest : !latest || latest.id !== proposed.id || latest.revision !== proposed.prior || latest.change === 'withdraw') {
      throw new Rejected(409, 'Perspective changed while the reflection ran.');
    }
    const sources = proposed.sources.map(source => {
      const existing = this.store.one(`SELECT e.id,coalesce((SELECT s.status FROM encounter_support s
        WHERE s.encounter=e.id ORDER BY s.seq DESC LIMIT 1),'available') AS status
        FROM perspective_encounters e WHERE e.profile=? AND e.kind=? AND e.source=?`, profile, source.kind, source.id);
      if (existing?.status && existing.status !== 'available') throw new Rejected(409, 'The encounter no longer supports this proposal.');
      return { ...source, existing: existing?.id };
    });
    const trace = randomUUID();
    const id = latest?.id ?? randomUUID();
    const now = this.store.clock();
    if (!latest) this.store.run('INSERT INTO perspectives VALUES (?,?,?,?)', id, profile, proposed.subject, subjectKey);
    this.store.run('INSERT INTO interpretations VALUES (?,?,?,?)', trace, profile, proposed.interpretation, now);
    for (const source of sources) {
      const eid = source.existing ?? randomUUID();
      if (!source.existing) this.store.run('INSERT INTO perspective_encounters VALUES (?,?,?,?,?,?)',
        eid, profile, source.kind, source.id, source.excerpt, now);
      this.store.run('INSERT INTO interpretation_sources VALUES (?,?)', trace, eid);
    }
    this.store.run(`INSERT INTO perspective_revisions(id,perspective,prior,change,position,reasons,uncertainty,reason,interpretation,reflection,created)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`, randomUUID(), id, proposed.prior ?? null, proposed.change, proposed.position,
    JSON.stringify(proposed.reasons), proposed.uncertainty, proposed.reason, trace, reflection, now);
  }
}
