import { createHash, randomUUID } from 'node:crypto';
import { words } from './context.mjs';
import { localClock } from './outbox.mjs';
import { Rejected, text } from './store.mjs';
import { evidenceReader, pinNotes } from './work-notes.mjs';

const modes = ['human', 'independent', 'making'];
const states = ['open', 'paused', 'blocked', 'resolved', 'dropped'];
const active = ['open', 'paused', 'blocked'];
const bases = ['thought', 'tool_evidence', 'artifact', 'fictional'];
const optional = (value, label, limit) => value == null || value === '' ? '' : text(value, label, limit);

function due(value) {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || Math.abs(value) > 8640000000000000) throw new Rejected(400, 'Choose a valid due time.');
  return value;
}
function view(row) {
  const { profile, request_key, original, notes, perspectives, ...publicRow } = row;
  return { ...publicRow, notes: JSON.parse(notes), perspectives: JSON.parse(perspectives) };
}

export class Investigations {
  constructor(store, vault, { perspectives, zoneOf = () => 'UTC' } = {}) {
    Object.assign(this, { store, vault, perspectives, zoneOf });
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS investigations (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), request_key TEXT NOT NULL, original TEXT NOT NULL,
        question TEXT NOT NULL, mode TEXT NOT NULL, reason TEXT NOT NULL, next_step TEXT NOT NULL, status TEXT NOT NULL,
        obstacle TEXT NOT NULL, revision INTEGER NOT NULL, due INTEGER, notes TEXT NOT NULL, perspectives TEXT NOT NULL, updated INTEGER NOT NULL,
        UNIQUE(profile,request_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS investigations_profile ON investigations(profile,status,updated);
      CREATE TABLE IF NOT EXISTS investigation_events (
        id TEXT PRIMARY KEY, investigation TEXT NOT NULL REFERENCES investigations(id), revision INTEGER NOT NULL,
        request_key TEXT NOT NULL, day TEXT NOT NULL, origin TEXT NOT NULL, data TEXT NOT NULL, created INTEGER NOT NULL,
        UNIQUE(investigation,revision), UNIQUE(investigation,request_key)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS investigation_day ON investigation_events(investigation,day) WHERE origin='routine';
    `);
  }
  async start(profile, input) {
    this.store.profile(profile);
    const key = text(input.key, 'Request key', 128);
    const { mode, paths = [], perspectives = [] } = input;
    if (!modes.includes(mode) || !Array.isArray(perspectives) || perspectives.length > 3 || !Array.isArray(paths) ||
        paths.length > 3) throw new Rejected(400, 'Choose an investigation mode and up to three notes or perspective links.');
    const question = text(input.question, 'Question', 500);
    const reason = text(input.reason, 'Why it matters', 600);
    const next = text(input.nextStep, 'Next step', 600);
    const when = due(input.due);
    const links = [...new Set(perspectives.map(id => text(id, 'Perspective ID', 128)))];
    const original = JSON.stringify({ question, mode, reason, next, when, links, paths });
    const check = () => {
      const row = this.store.one('SELECT * FROM investigations WHERE profile=? AND request_key=?', profile, key);
      if (!row) return null;
      if (row.original !== original) throw new Rejected(409, 'Request key already names a different investigation.');
      return view(row);
    };
    const previous = check();
    if (previous) return previous;
    const notes = await pinNotes(this.vault, profile, paths);
    return this.store.transaction(() => {
      const replay = check();
      if (replay) return replay;
      const outstanding = this.store.all(`SELECT question,mode FROM investigations WHERE profile=? AND status IN ('open','paused','blocked')`, profile);
      if (outstanding.length >= 3) throw new Rejected(409, 'Three investigations are already active.');
      if (outstanding.some(row => row.mode === mode && row.question.toLowerCase() === question.toLowerCase())) {
        throw new Rejected(409, 'That question already has an active investigation.');
      }
      if (links.some(id => !this.store.one('SELECT 1 FROM perspectives WHERE id=? AND profile=?', id, profile))) {
        throw new Rejected(404, 'A linked perspective was not found.');
      }
      const id = randomUUID();
      this.store.run(`INSERT INTO investigations VALUES (?,?,?,?,?,?,?,?,'open','',0,?,?,?,?)`, id, profile, key,
        original, question, mode, reason, next, when, JSON.stringify(notes), JSON.stringify(links), this.store.clock());
      return this.get(profile, id);
    });
  }
  get(profile, id) {
    const row = this.store.one('SELECT * FROM investigations WHERE profile=? AND id=?', profile, id);
    if (!row) throw new Rejected(404, 'Investigation not found.');
    return view(row);
  }
  list(profile) {
    this.store.profile(profile);
    return this.store.all('SELECT * FROM investigations WHERE profile=? ORDER BY updated DESC,rowid DESC LIMIT 50', profile).map(view);
  }
  history(profile, id) {
    this.get(profile, id);
    return this.store.all(`SELECT id,revision,day,origin,data,created FROM investigation_events
      WHERE investigation=? ORDER BY revision DESC LIMIT 50`, id).map(row => {
      const { signature, ...data } = JSON.parse(row.data);
      return { ...row, data };
    });
  }
  session(profile, occurrence, zone) {
    const day = localClock(occurrence, zone).day;
    const ready = this.store.all(`SELECT * FROM investigations v WHERE profile=? AND status='open' AND mode<>'human'
      AND (due IS NULL OR due<=?) AND NOT EXISTS (
        SELECT 1 FROM investigation_events e WHERE e.investigation=v.id AND e.day=? AND e.origin='routine'
      ) ORDER BY v.due IS NULL,v.due,v.updated LIMIT 3`, profile, occurrence, day).map(view);
    const currentViews = this.perspectives?.current(profile).filter(row => row.supported) ?? [];
    const notes = ready.flatMap(row => row.notes.map((note, i) =>
      ({ ...note, investigation: row.id, id: row.id + ':' + (i + 1) })));
    return {
      investigations: ready.map(row => ({ id: row.id, revision: row.revision, question: row.question, mode: row.mode,
        reason: row.reason, nextStep: row.next_step,
        perspectives: currentViews.filter(view => row.perspectives.includes(view.id)).slice(0, 2)
          .map(({ subject, position }) => ({ subject, position: position.slice(0, 220).toWellFormed() })),
        notes: notes.filter(note => note.investigation === row.id).map(({ id, path }) => ({ id, path })) })),
      day, ...evidenceReader(this.vault, profile, notes, 'investigation'),
    };
  }
  humanContext(profile, query, now = this.store.clock()) {
    const terms = words(query);
    if (!terms.size) return [];
    const rows = this.store.all(`SELECT id,question,next_step FROM investigations WHERE profile=? AND mode='human'
      AND status='open' AND (due IS NULL OR due<=?) ORDER BY updated DESC LIMIT 20`, profile, now);
    const matches = rows.map(row => ({ row, score: [...words(row.question)].filter(word => terms.has(word)).length }));
    let budget = 850;
    const context = [];
    for (const { row } of matches.filter(item => item.score > 0).sort((a, b) => b.score - a.score)) {
      const item = { id: row.id, question: row.question, nextStep: row.next_step.slice(0, 150).toWellFormed() };
      budget -= Buffer.byteLength(JSON.stringify(item));
      if (budget < 0) break;
      context.push(item);
      if (context.length >= 2) break;
    }
    return context;
  }
  answerFromTurn(operation, call, input, allowed) {
    const quote = text(input.quote, 'Owner response', 500);
    const args = JSON.stringify({ id: input.id, quote });
    return this.store.transaction(() => {
      const previous = this.store.one('SELECT args,result FROM receipts WHERE operation=? AND call=?', operation, call);
      if (previous) {
        if (previous.args !== args) throw new Rejected(409, 'This tool call already recorded a different answer.');
        return JSON.parse(previous.result);
      }
      const turn = this.store.turnInput(operation);
      if (!turn || this.store.one('SELECT state FROM operations WHERE id=?', operation)?.state !== 'running') {
        throw new Rejected(409, 'The turn is no longer active.');
      }
      if (!allowed.some(row => row.id === input.id) || !turn.input.includes(quote)) {
        throw new Rejected(422, 'Use an available owner follow-up and a verbatim answer from this turn.');
      }
      const item = this.get(turn.profile, input.id);
      if (item.mode !== 'human' || item.status !== 'open') throw new Rejected(409, 'The owner follow-up is no longer open.');
      const id = this.applyLocked(item, item.revision, 'turn:' + operation + ':' + call,
        localClock(this.store.clock(), this.zoneOf(turn.profile)).day, 'owner',
        { ...this.updateFields(item, { status: 'resolved', result: quote }), basis: 'owner_report', evidence: [turn.evidence] });
      const receipt = { status: 'committed', id, evidence: turn.evidence };
      this.store.run('INSERT INTO receipts VALUES (?,?,?,?)', operation, call, args, JSON.stringify(receipt));
      return receipt;
    });
  }
  progressLocked(profile, input, session, key) {
    const scope = session?.investigations.find(row => row.id === input.id);
    if (!scope) throw new Rejected(404, 'That investigation is not due in this window.');
    const item = this.get(profile, input.id);
    const { status, basis, sources = [] } = input;
    if (!['open', 'blocked', 'resolved'].includes(status) || !bases.includes(basis) || !Array.isArray(sources) || sources.length > 3) {
      throw new Rejected(422, 'Invalid investigation result.');
    }
    const evidence = [...new Set(sources)].map(id => session.receipts.get(id));
    if (evidence.some(row => row?.investigation !== item.id) || (basis === 'tool_evidence' && !evidence.length)) {
      throw new Rejected(422, 'The cited notes must have been read for this investigation.');
    }
    const artifact = basis === 'artifact' && item.mode === 'making' && input.artifact
      ? { title: text(input.artifact.title, 'Artifact title', 100), content: text(input.artifact.content, 'Artifact content', 6000) } : null;
    if (basis === 'artifact' && !artifact) throw new Rejected(422, 'A making result needs an actual artifact.');
    const changes = this.updateFields(item, input);
    if (!changes.result && !changes.obstacle && !artifact) throw new Rejected(422, 'Record the result, artifact, or obstacle.');
    return this.applyLocked(item, scope.revision, key, session.day, 'routine', { ...changes, basis, evidence, artifact });
  }
  updateFields(item, input) {
    if (!states.includes(input.status)) throw new Rejected(400, 'Choose an investigation status.');
    const obstacle = optional(input.obstacle, 'Obstacle', 600);
    if (input.status === 'blocked' && !obstacle) throw new Rejected(422, 'A blocked investigation needs an obstacle.');
    const result = optional(input.result, 'Result', 1000);
    const nextStep = input.nextStep === undefined ? item.next_step : optional(input.nextStep, 'Next step', 600);
    return { status: input.status, obstacle, result, nextStep, due: input.due === undefined ? item.due : due(input.due) };
  }
  async update(profile, id, input, zone) {
    const key = 'owner:' + text(input.key, 'Request key', 128);
    const before = this.get(profile, id);
    const prior = this.store.one('SELECT id,data FROM investigation_events WHERE investigation=? AND request_key=?', id, key);
    const signature = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    if (prior) {
      if (JSON.parse(prior.data).signature !== signature) throw new Rejected(409, 'Request key already names a different update.');
      return prior.id;
    }
    if (before.revision !== input.revision) throw new Rejected(409, 'Investigation changed before updating.');
    const notes = input.paths === undefined ? null : await pinNotes(this.vault, profile, input.paths);
    const data = { ...this.updateFields(before, input), notes, basis: 'owner_report', signature };
    return this.store.transaction(() => this.applyLocked(this.get(profile, id), input.revision, key,
      localClock(this.store.clock(), zone).day, 'owner', data));
  }
  applyLocked(item, revision, key, day, origin, data) {
    const previous = this.store.one('SELECT id,data FROM investigation_events WHERE investigation=? AND request_key=?', item.id, key);
    const encoded = JSON.stringify(data);
    if (previous) {
      if (previous.data !== encoded) throw new Rejected(409, 'Request key already names a different update.');
      return previous.id;
    }
    if (item.revision !== revision || !active.includes(item.status)) throw new Rejected(409, 'Investigation changed before updating.');
    if (data.status === 'resolved' && !data.result && !data.artifact) throw new Rejected(422, 'Record a result before resolving this investigation.');
    if (origin === 'routine' && this.store.one(`SELECT 1 FROM investigation_events WHERE investigation=? AND day=? AND origin='routine'`,
      item.id, day)) throw new Rejected(409, 'This investigation already advanced today.');
    const id = randomUUID();
    const now = this.store.clock();
    this.store.run('INSERT INTO investigation_events VALUES (?,?,?,?,?,?,?,?)', id, item.id, revision + 1, key, day, origin, encoded, now);
    this.store.run('UPDATE investigations SET revision=?,next_step=?,status=?,obstacle=?,due=?,notes=?,updated=? WHERE id=?',
      revision + 1, data.nextStep, data.status, data.obstacle, data.due, JSON.stringify(data.notes ?? item.notes), now, item.id);
    return id;
  }
}
