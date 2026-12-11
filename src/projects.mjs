import { randomUUID } from 'node:crypto';
import { localClock } from './outbox.mjs';
import { Rejected, text } from './store.mjs';

const types = ['learning', 'project', 'problem', 'work', 'people', 'health', 'other'];
const dispositions = ['open', 'resolved', 'dropped'];
const bases = ['thought', 'fictional', 'tool_evidence'];
const optional = (value, label, limit) => value == null || value === '' ? '' : text(value, label, limit);

function view(row) {
  return { ...row, notes: JSON.parse(row.notes) };
}

export class Projects {
  constructor(store, vault) {
    Object.assign(this, { store, vault });
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS life_projects (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), request_key TEXT NOT NULL, original TEXT NOT NULL,
        title TEXT NOT NULL, category TEXT NOT NULL, premise TEXT NOT NULL, weeks INTEGER NOT NULL, notes TEXT NOT NULL,
        status TEXT NOT NULL, revision INTEGER NOT NULL, next_action TEXT NOT NULL, obstacle TEXT NOT NULL, started INTEGER NOT NULL,
        UNIQUE(profile,request_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS life_projects_profile ON life_projects(profile,status,started);
      CREATE TABLE IF NOT EXISTS life_project_events (
        id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES life_projects(id), revision INTEGER NOT NULL,
        request_key TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL, details TEXT NOT NULL, created INTEGER NOT NULL,
        UNIQUE(project,revision), UNIQUE(project,request_key)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS project_daily_step ON life_project_events(project,day) WHERE kind='progress';
    `);
  }
  async start(profile, input) {
    this.store.profile(profile);
    const key = text(input.key, 'Request key', 128);
    const { category, weeks, paths = [] } = input;
    if (!types.includes(category) || !Number.isInteger(weeks) || weeks < 1 || weeks > 12 ||
        !Array.isArray(paths) || paths.length > 3) throw new Rejected(400, 'Choose a category, one to twelve weeks, and up to three notes.');
    const title = text(input.title, 'Project title', 80);
    const premise = text(input.premise, 'Project premise', 400);
    const next = optional(input.nextAction, 'Next action', 500);
    const selected = [...new Set(paths.map(path => text(path, 'Note path', 420)))];
    const original = JSON.stringify({ title, category, weeks, premise, next, selected });
    const existing = this.store.one('SELECT * FROM life_projects WHERE profile=? AND request_key=?', profile, key);
    if (existing) return this.retry(existing, original);
    const notes = await Promise.all(selected.map(async path => ({ path, version: (await this.vault.read(profile, path)).version })));
    return this.store.transaction(() => {
      const row = this.store.one('SELECT * FROM life_projects WHERE profile=? AND request_key=?', profile, key);
      if (row) return this.retry(row, original);
      const active = this.active(profile);
      if (active.length >= 2) throw new Rejected(409, 'Two projects are already active.');
      if (active.some(row => row.title.normalize('NFKC').toLowerCase() === title.normalize('NFKC').toLowerCase())) {
        throw new Rejected(409, 'A project with that title is already active.');
      }
      const id = randomUUID();
      this.store.run(`INSERT INTO life_projects VALUES (?,?,?,?,?,?,?,?,?,'open',0,?,'',?)`,
        id, profile, key, original, title, category, premise, weeks, JSON.stringify(notes), next, this.store.clock());
      return this.get(profile, id);
    });
  }
  retry(previous, original) {
    if (previous.original !== original) throw new Rejected(409, 'Request key already names a different project.');
    return view(previous);
  }
  active(profile) {
    return this.store.all("SELECT * FROM life_projects WHERE profile=? AND status='open' ORDER BY started,id", profile).map(view);
  }
  list(profile) {
    this.store.profile(profile);
    return this.store.all('SELECT * FROM life_projects WHERE profile=? ORDER BY started DESC,rowid DESC LIMIT 50', profile)
      .map(row => this.publicProject(view(row)));
  }
  publicProject({ profile, request_key, original, ...row }) { return row; }
  get(profile, id) {
    const row = this.store.one('SELECT * FROM life_projects WHERE profile=? AND id=?', profile, id);
    if (!row) throw new Rejected(404, 'Project not found.');
    return view(row);
  }
  history(profile, id) {
    this.get(profile, id);
    return this.store.all('SELECT id,revision,day,kind,details,created FROM life_project_events WHERE project=? ORDER BY revision DESC', id)
      .map(row => ({ ...row, details: JSON.parse(row.details) }));
  }
  session(profile, occurrence, zone) {
    const day = localClock(occurrence, zone).day;
    const active = this.active(profile).filter(row => !this.store.one(
      "SELECT 1 FROM life_project_events WHERE project=? AND day=? AND kind='progress'", row.id, day));
    const notes = active.flatMap(row => row.notes.map((note, i) => ({ ...note, project: row.id, id: row.id + ':' + (i + 1) })));
    const receipts = new Map();
    let attempts = 0;
    return {
      projects: active.map(row => ({ id: row.id, revision: row.revision, title: row.title, premise: row.premise,
        nextAction: row.next_action, obstacle: row.obstacle,
        notes: notes.filter(note => note.project === row.id).map(({ id, path }) => ({ id, path })) })),
      day, receipts,
      read: async (id, phrase) => {
        if (++attempts > 3) return { status: 'read_limit' };
        const target = notes.find(note => note.id === id);
        if (!target) throw new Rejected(404, 'Project note not found.');
        const wanted = optional(phrase, 'Exact phrase', 100);
        const current = await this.vault.read(profile, target.path).catch(error => {
          if (error instanceof Rejected && error.status === 404) return null;
          throw error;
        });
        if (!current || current.version !== target.version) return { status: current ? 'changed' : 'missing', id };
        const at = wanted ? current.content.indexOf(wanted) : 0;
        if (at < 0 || !current.content.trim()) return { status: 'no_excerpt', id };
        const start = Math.max(0, at - 300);
        const excerpt = current.content.slice(start, start + 1200).toWellFormed();
        const receipt = { project: target.project, path: target.path, version: target.version };
        receipts.set(id, receipt);
        return { status: 'read', id, ...receipt, excerpt };
      },
    };
  }
  progressLocked(profile, input, session, key) {
    const project = this.get(profile, input.id);
    const scope = session.projects.find(row => row.id === project.id);
    if (!scope) throw new Rejected(409, 'No progress is due for that project in this window.');
    const basis = input.basis;
    const ids = input.sources ?? [];
    if (!bases.includes(basis) || !Array.isArray(ids) || ids.length > 3) throw new Rejected(400, 'Invalid project result basis.');
    const evidence = [...new Set(ids)].map(id => session.receipts.get(id));
    if (evidence.some(row => row?.project !== project.id) || (basis === 'tool_evidence' && !evidence.length)) {
      throw new Rejected(422, 'Project evidence must come from a note read for that project in this window.');
    }
    const detail = optional(input.result, 'Project result', 1000);
    const obstacle = optional(input.obstacle, 'Project obstacle', 500);
    if (!detail && !obstacle) throw new Rejected(400, 'Record the result or what blocked the step.');
    const data = { basis, result: detail, obstacle, nextAction: optional(input.nextAction, 'Next action', 500), evidence };
    return this.applyLocked(project, scope.revision, key, session.day, 'progress', data);
  }
  async repin(profile, id, input, zone) {
    const key = 'sources:' + text(input.key, 'Request key', 128);
    const project = this.get(profile, id);
    const old = this.store.one('SELECT id FROM life_project_events WHERE project=? AND request_key=?', id, key);
    if (old) return old.id;
    if (project.status !== 'open' || project.revision !== input.revision) {
      throw new Rejected(409, 'Project changed before approving its note versions.');
    }
    const notes = await Promise.all(project.notes.map(async ({ path }) =>
      ({ path, version: (await this.vault.read(profile, path)).version })));
    return this.store.transaction(() => {
      const current = this.get(profile, id);
      const event = this.applyLocked(current, input.revision, key, localClock(this.store.clock(), zone).day, 'sources', { notes });
      this.store.run('UPDATE life_projects SET notes=? WHERE id=?', JSON.stringify(notes), id);
      return event;
    });
  }
  close(profile, id, input, zone) {
    const key = text(input.key, 'Request key', 128);
    if (!dispositions.slice(1).includes(input.status)) throw new Rejected(400, 'Choose resolved or dropped.');
    const data = { status: input.status, result: text(input.result, 'Outcome', 300) };
    return this.store.transaction(() => this.applyLocked(this.get(profile, id), input.revision,
      'owner:' + key, localClock(this.store.clock(), zone).day, 'end', data));
  }
  applyLocked(project, expected, key, day, kind, data) {
    const existing = this.store.one('SELECT id,kind,details FROM life_project_events WHERE project=? AND request_key=?', project.id, key);
    const details = JSON.stringify(data);
    if (existing) {
      if (existing.kind !== kind || existing.details !== details) throw new Rejected(409, 'Request key already names a different project event.');
      return existing.id;
    }
    if (project.status !== 'open' || project.revision !== expected) throw new Rejected(409, 'Project changed before this update was recorded.');
    if (kind === 'progress' && this.store.one(
      "SELECT 1 FROM life_project_events WHERE project=? AND day=? AND kind='progress'", project.id, day)) {
      throw new Rejected(409, 'That project already recorded its step today.');
    }
    const id = randomUUID();
    this.store.run('INSERT INTO life_project_events VALUES (?,?,?,?,?,?,?,?)',
      id, project.id, expected + 1, key, day, kind, details, this.store.clock());
    this.store.run('UPDATE life_projects SET revision=?,status=?,next_action=?,obstacle=? WHERE id=?',
      expected + 1, data.status ?? project.status, data.nextAction ?? project.next_action, data.obstacle ?? project.obstacle, project.id);
    return id;
  }
}
