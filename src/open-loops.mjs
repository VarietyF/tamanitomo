import { randomUUID } from 'node:crypto';
import { localClock } from './outbox.mjs';
import { words } from './context.mjs';
import { Rejected, text } from './store.mjs';

const states = new Set(['open', 'paused', 'closed']);
const fullDate = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:[zZ]|[+-]\d{2}:\d{2})$/;

function dueDate(input) {
  if (input === '' || input == null) return null;
  if (typeof input !== 'string' || !fullDate.test(input)) throw new Rejected(400, 'Use an ISO date and timezone for the follow-up.');
  const at = Date.parse(input);
  const calendar = Date.parse(input.slice(0, 10));
  if (!Number.isSafeInteger(at) || !Number.isFinite(calendar) ||
      new Date(calendar).toISOString().slice(0, 10) !== input.slice(0, 10)) throw new Rejected(400, 'Invalid follow-up date.');
  return at;
}

function fields(input) {
  return {
    title: text(input.title, 'Title', 160),
    detail: input.detail ? text(input.detail, 'Detail', 600) : '',
    gentleUse: text(input.gentleUse, 'When to follow up', 300),
    due: dueDate(input.due),
  };
}

export class OpenLoops {
  constructor(store, { zoneOf = () => 'UTC' } = {}) {
    this.store = store;
    this.zoneOf = zoneOf;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS open_loops (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), request_key TEXT NOT NULL,
        original TEXT NOT NULL, evidence TEXT REFERENCES messages(id), quote TEXT, version INTEGER NOT NULL,
        title TEXT NOT NULL, detail TEXT NOT NULL, gentle_use TEXT NOT NULL, due INTEGER,
        state TEXT NOT NULL CHECK(state IN ('open','paused','closed')), updated INTEGER NOT NULL,
        UNIQUE(profile,request_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS open_loops_profile ON open_loops(profile,state,updated);
      CREATE INDEX IF NOT EXISTS open_loops_evidence ON open_loops(evidence);
      CREATE TABLE IF NOT EXISTS loop_revisions (
        loop TEXT NOT NULL REFERENCES open_loops(id), version INTEGER NOT NULL, change_key TEXT NOT NULL,
        snapshot TEXT NOT NULL, note TEXT NOT NULL, updated INTEGER NOT NULL,
        PRIMARY KEY(loop,version), UNIQUE(loop,change_key)
      ) STRICT;
    `);
  }
  add(profile, input) {
    this.store.profile(profile);
    const key = text(input.key, 'Request key', 128);
    const value = fields(input);
    return this.store.transaction(() => this.insert(profile, 'owner:' + key, value, null, null));
  }
  insert(profile, key, value, evidence, quote) {
    const original = JSON.stringify(value);
    const existing = this.store.one('SELECT * FROM open_loops WHERE profile=? AND request_key=?', profile, key);
    if (existing) {
      if (existing.original !== original) throw new Rejected(409, 'Request key already names a different loop.');
      return publicRow(existing);
    }
    const now = this.store.clock();
    const id = randomUUID();
    this.store.run(`INSERT INTO open_loops VALUES (?,?,?,?,?,?,1,?,?,?,?,'open',?)`,
      id, profile, key, original, evidence, quote, value.title, value.detail, value.gentleUse, value.due, now);
    this.store.run('INSERT INTO loop_revisions VALUES (?,1,?,?,?,?)',
      id, 'initial', JSON.stringify({ ...value, state: 'open' }), '', now);
    return this.get(profile, id);
  }
  fromTurn(operation, call, input) {
    const value = { ...fields(input), quote: text(input.quote, 'Owner quote', 500) };
    const args = JSON.stringify(value);
    return this.store.transaction(() => {
      const previous = this.store.one('SELECT args,result FROM receipts WHERE operation=? AND call=?', operation, call);
      if (previous) {
        if (previous.args !== args) throw new Rejected(409, 'This tool call already recorded a different loop.');
        return JSON.parse(previous.result);
      }
      if (this.store.one('SELECT state FROM operations WHERE id=?', operation)?.state !== 'running') {
        throw new Rejected(409, 'The turn is no longer active.');
      }
      const turn = this.store.turnInput(operation);
      if (!turn.input.includes(value.quote)) throw new Rejected(422, 'The quote must appear verbatim in this owner message.');
      const existing = this.store.one('SELECT id FROM open_loops WHERE evidence=? AND original=? ORDER BY rowid LIMIT 1',
        turn.evidence, args);
      const loop = existing ?? this.insert(turn.profile, 'turn:' + operation + ':' + call, value, turn.evidence, value.quote);
      const result = { status: 'committed', id: loop.id, evidence: turn.evidence };
      this.store.run('INSERT INTO receipts VALUES (?,?,?,?)', operation, call, args, JSON.stringify(result));
      return result;
    });
  }
  get(profile, id) {
    const row = this.store.one('SELECT * FROM open_loops WHERE profile=? AND id=?', profile, id);
    if (!row) throw new Rejected(404, 'Open loop not found.');
    return publicRow(row);
  }
  list(profile) {
    this.store.profile(profile);
    return this.store.all(`SELECT * FROM open_loops WHERE profile=? ORDER BY CASE state
      WHEN 'open' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END,updated DESC,rowid DESC LIMIT 100`, profile).map(publicRow);
  }
  history(profile, id) {
    this.get(profile, id);
    return this.store.all('SELECT version,snapshot,note,updated FROM loop_revisions WHERE loop=? ORDER BY version DESC', id)
      .map(row => ({ version: row.version, snapshot: JSON.parse(row.snapshot), note: row.note, updated: row.updated }));
  }
  revise(profile, id, input) {
    const key = 'owner:' + text(input.key, 'Request key', 128);
    if (!states.has(input.state) || !Number.isSafeInteger(input.version)) throw new Rejected(400, 'Specify a valid state and version.');
    const note = input.note ? text(input.note, 'Revision note', 300) : '';
    return this.store.transaction(() => {
      const old = this.get(profile, id);
      const prior = this.store.one('SELECT version,snapshot,note FROM loop_revisions WHERE loop=? AND change_key=?', id, key);
      const basis = prior ? JSON.parse(prior.snapshot) : old;
      const changes = {
        title: basis.title,
        detail: input.detail === undefined ? basis.detail : input.detail ? text(input.detail, 'Detail', 600) : '',
        gentleUse: input.gentleUse === undefined ? basis.gentleUse : text(input.gentleUse, 'When to follow up', 300),
        due: input.due === undefined ? basis.due : dueDate(input.due),
        state: input.state,
      };
      const snapshot = JSON.stringify(changes);
      if (prior) {
        if (prior.snapshot !== snapshot || prior.note !== note || input.version !== prior.version - 1) {
          throw new Rejected(409, 'Request key already names a different update.');
        }
        return old;
      }
      if (input.version !== old.version) throw new Rejected(409, 'This loop changed. Reload before updating.');
      const next = old.version + 1;
      const at = this.store.clock();
      this.store.run(`UPDATE open_loops SET detail=?,gentle_use=?,due=?,state=?,version=?,updated=? WHERE id=?`,
        changes.detail, changes.gentleUse, changes.due, changes.state, next, at, id);
      this.store.run('INSERT INTO loop_revisions VALUES (?,?,?,?,?,?)', id, next, key, snapshot, note, at);
      return this.get(profile, id);
    });
  }
  context(profile, query, now = this.store.clock()) {
    const terms = words(query);
    const zone = this.zoneOf(profile);
    const today = localClock(now, zone).day;
    const floor = now - 27 * 3600000;
    const byDate = this.store.all(`SELECT * FROM open_loops WHERE profile=? AND state='open' AND due BETWEEN ? AND ?
      ORDER BY due DESC LIMIT 50`, profile, floor, now);
    const recent = terms.size ? this.store.all(`SELECT * FROM open_loops WHERE profile=? AND state='open'
      ORDER BY updated DESC,rowid DESC LIMIT 100`, profile) : [];
    const candidates = new Map([...byDate, ...recent].map(row => [row.id, row]));
    const relevant = [...candidates.values()].map(row => {
      const due = row.due !== null && row.due <= now && row.due >= floor && localClock(row.due, zone).day === today;
      const overlap = [...words(row.title + ' ' + row.detail)].filter(word => terms.has(word)).length;
      return { row, due, score: overlap + (due ? 2 : 0) };
    }).filter(row => row.score > 0).sort((a, b) => b.score - a.score);
    let remaining = 1160;
    const results = [];
    for (const { row, due } of relevant) {
      const item = { id: row.id, version: row.version, title: row.title, detail: row.detail.slice(0, 200).toWellFormed(), gentleUse: row.gentle_use, due };
      const length = Buffer.byteLength(JSON.stringify(item));
      if (length > remaining) continue;
      results.push(item);
      remaining -= length;
      if (results.length >= 3) break;
    }
    return results;
  }
}

function publicRow(row) {
  return { id: row.id, title: row.title, detail: row.detail, gentleUse: row.gentle_use, due: row.due, state: row.state,
    version: row.version, evidence: row.evidence, quote: row.quote, updated: row.updated };
}
