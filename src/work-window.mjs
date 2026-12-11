import { randomUUID } from 'node:crypto';
import { Rejected, text } from './store.mjs';

export class WorkWindow {
  constructor(store, { vault, presence, sensors, loops, projects, investigations, cast, notebook, outbox, outreachTarget = () => null, generate }) {
    Object.assign(this, { store, vault, presence, sensors, loops, projects, investigations, cast, notebook, outbox, outreachTarget, generate });
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS missions (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), request_key TEXT NOT NULL,
        question TEXT NOT NULL, paths TEXT NOT NULL, state TEXT NOT NULL
          CHECK(state IN ('pending','claimed','done','canceled')), created INTEGER NOT NULL,
        updated INTEGER NOT NULL, result TEXT, detail TEXT, UNIQUE(profile,request_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS missions_pending ON missions(profile,state,updated);
      CREATE TABLE IF NOT EXISTS mission_note_versions (
        mission TEXT NOT NULL REFERENCES missions(id), path TEXT NOT NULL, version TEXT NOT NULL,
        PRIMARY KEY(mission,path)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS independent_activity (
        profile TEXT NOT NULL REFERENCES profiles(id), kind TEXT NOT NULL, occurrence INTEGER NOT NULL,
        title TEXT NOT NULL, detail TEXT NOT NULL, basis TEXT NOT NULL, PRIMARY KEY(profile,kind,occurrence)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS activity_archive (
        profile TEXT NOT NULL, kind TEXT NOT NULL, occurrence INTEGER NOT NULL, month TEXT NOT NULL,
        PRIMARY KEY(profile,kind,occurrence),
        FOREIGN KEY(profile,kind,occurrence) REFERENCES independent_activity(profile,kind,occurrence)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS autonomy_input (
        profile TEXT PRIMARY KEY REFERENCES profiles(id), snapshot TEXT NOT NULL, considered INTEGER NOT NULL
      ) STRICT;
    `);
  }
  async request(profile, input) {
    this.store.profile(profile);
    const key = text(input.key, 'Request key', 128);
    const question = text(input.question, 'Mission question', 1000);
    if (!Array.isArray(input.paths) || !input.paths.length || input.paths.length > 3) {
      throw new Rejected(400, 'Choose one to three Markdown notes.');
    }
    const paths = [...new Set(input.paths.map(path => text(path, 'Vault note', 200)))];
    const packed = JSON.stringify(paths);
    const current = this.store.one('SELECT * FROM missions WHERE profile=? AND request_key=?', profile, key);
    const versions = current ? [] : await Promise.all(paths.map(async path => {
      const { version } = await this.vault.read(profile, path);
      return { path, version };
    }));
    return this.store.transaction(() => {
      const row = this.store.one('SELECT * FROM missions WHERE profile=? AND request_key=?', profile, key);
      if (row) {
        if (row.question !== question || row.paths !== packed) throw new Rejected(409, 'Request key already names a different mission.');
        return view(row);
      }
      const id = randomUUID();
      const now = this.store.clock();
      this.store.run("INSERT INTO missions VALUES (?,?,?,?,?,'pending',?,?,NULL,NULL)", id, profile, key, question, packed, now, now);
      for (const { path, version } of versions) this.store.run('INSERT INTO mission_note_versions VALUES (?,?,?)', id, path, version);
      return view(this.store.one('SELECT * FROM missions WHERE id=?', id));
    });
  }
  list(profile) {
    this.store.profile(profile);
    return {
      missions: this.store.all('SELECT * FROM missions WHERE profile=? ORDER BY created DESC,rowid DESC LIMIT 50', profile).map(view),
      activities: this.store.all(`SELECT kind,occurrence,title,detail,basis FROM independent_activity a WHERE profile=?
        AND NOT EXISTS (SELECT 1 FROM activity_archive b WHERE b.profile=a.profile AND b.kind=a.kind AND b.occurrence=a.occurrence)
        ORDER BY occurrence DESC LIMIT 50`, profile),
    };
  }
  cancel(profile, id) {
    const changed = this.store.run("UPDATE missions SET state='canceled',updated=? WHERE profile=? AND id=? AND state='pending'",
      this.store.clock(), profile, id);
    if (!changed.changes) throw new Rejected(409, 'Only a pending mission can be canceled.');
  }
  recover() {
    this.store.run("UPDATE missions SET state='pending',updated=?,detail=? WHERE state='claimed'",
      this.store.clock(), 'Interrupted before a result was saved.');
  }
  claim(profile) {
    return this.store.one(`UPDATE missions SET state='claimed',updated=? WHERE id=(SELECT id FROM missions
      WHERE profile=? AND state='pending' ORDER BY updated,rowid LIMIT 1) RETURNING *`, this.store.clock(), profile);
  }
  context(profile, occurrence) {
    const scene = this.presence?.current(profile);
    return {
      scene: scene ? { at: scene.at, activity: scene.activity, mood: scene.mood, location: scene.location } : null,
      observations: this.sensors?.context(profile, occurrence) ?? [],
      callbacks: this.loops?.context(profile, '', occurrence) ?? [],
      ...(this.cast ? { canIntroduce: true, company: this.cast.context(profile, scene, occurrence) } : {}),
      recent: this.store.all(`SELECT kind,title,detail,basis FROM independent_activity
        WHERE profile=? ORDER BY occurrence DESC LIMIT 4`, profile),
    };
  }
  activity(profile, kind, occurrence, output) {
    if (output?.kind === 'rest') return { state: 'skipped', detail: 'No independent action was taken.' };
    if (!['thought', 'fictional'].includes(output?.kind)) throw new Error('Invalid independent activity result.');
    const title = text(output.title, 'Activity', 100);
    const detail = text(output.detail, 'Record', 1000);
    const row = this.store.run('INSERT OR IGNORE INTO independent_activity VALUES (?,?,?,?,?,?)',
      profile, kind, occurrence, title, detail, output.kind);
    return row.changes ? { state: 'completed', detail: 'Saved a private ' + output.kind + ' record.' }
      : { state: 'skipped', detail: 'An activity already exists for this occurrence.' };
  }
  async window({ profile, occurrence, zone = 'UTC' }) {
    if (this.notebook?.handled(profile, occurrence)) return { state: 'skipped', detail: 'Private window already recorded.' };
    const mission = this.claim(profile);
    if (!mission) {
      const privateContext = this.notebook?.context(profile, occurrence);
      if (privateContext) {
        const context = { ...privateContext, scene: this.context(profile, occurrence).scene };
        const output = await this.generate({ profile: this.store.profile(profile), kind: 'notebook', context });
        return this.notebook.save(profile, occurrence, output, privateContext);
      }
      const session = this.workScopes(profile, occurrence, zone);
      const output = await this.personal(profile, 'window', this.context(profile, occurrence), session);
      return this.store.transaction(() => this.recordLocked(profile, 'window', occurrence, output, session));
    }
    try {
      const notes = JSON.parse(mission.paths).map((path, index) => ({ id: 'note-' + (index + 1), path }));
      const pins = new Map(this.store.all('SELECT path,version FROM mission_note_versions WHERE mission=?', mission.id)
        .map(row => [row.path, row.version]));
      const receipts = new Map();
      const cached = new Map();
      let reads = 0;
      const readNote = async (id, query) => {
        if (++reads > 6) return { status: 'read_limit' };
        const target = notes.find(note => note.id === id);
        if (!target) throw new Rejected(404, 'No selected note with that ID.');
        const wanted = query === undefined ? '' : text(query, 'Exact phrase', 100);
        if (!cached.has(id)) cached.set(id, this.vault.read(profile, target.path).catch(error => {
          if (error instanceof Rejected && error.status === 404) return null;
          throw error;
        }));
        const current = await cached.get(id);
        if (!current) return { status: 'missing', id };
        const { version, content } = current;
        if (pins.has(target.path) && pins.get(target.path) !== version) return { status: 'changed', id };
        const found = wanted ? content.indexOf(wanted) : 0;
        if (found < 0 || !content.trim()) return { status: 'no_excerpt', id };
        const start = Math.max(0, found - 800);
        const excerpt = content.slice(start, start + 2000).toWellFormed();
        receipts.set(id, { path: target.path, version });
        return { status: 'read', id, path: target.path, version, excerpt };
      };
      const output = await this.generate({
        profile: this.store.profile(profile), kind: 'mission', question: mission.question, notes, readNote,
      });
      if (output?.kind === 'release') {
        this.release(mission.id, text(output.detail, 'Obstacle', 500));
        return { state: 'skipped', detail: 'Released mission pending further evidence.' };
      }
      const ids = output?.sources;
      if (output?.kind !== 'answer' || !Array.isArray(ids) || !ids.length ||
          ids.some(id => !receipts.has(id))) throw new Error('Answer did not cite returned sources.');
      const answer = text(output.answer, 'Result', 3000);
      const sources = [...new Set(ids)].map(id => receipts.get(id));
      this.store.run("UPDATE missions SET state='done',updated=?,result=?,detail=NULL WHERE id=? AND state='claimed'",
        this.store.clock(), JSON.stringify({ answer, sources }), mission.id);
      return { state: 'completed', detail: 'Saved sourced mission ' + mission.id + '.' };
    } catch (error) {
      this.release(mission.id, error instanceof Rejected && error.status === 404
        ? 'A selected note is missing.' : 'The sources or result could not be verified.');
      return { state: 'failed', detail: 'The mission remains pending.' };
    }
  }
  release(id, detail) {
    this.store.run("UPDATE missions SET state='pending',updated=?,detail=? WHERE id=? AND state='claimed'",
      this.store.clock(), detail, id);
  }
  workScopes(profile, occurrence, zone) {
    return {
      projects: this.projects?.session(profile, occurrence, zone),
      investigations: this.investigations?.session(profile, occurrence, zone),
    };
  }
  personal(profile, kind, context, session) {
    return this.generate({ profile: this.store.profile(profile), kind, context,
      ...(session.projects?.projects.length ? { projects: session.projects.projects, readProject: session.projects.read } : {}),
      ...(session.investigations?.investigations.length
        ? { investigations: session.investigations.investigations, readInvestigation: session.investigations.read } : {}) });
  }
  recordLocked(profile, kind, occurrence, output, session) {
    if (output?.kind === 'new_person') {
      if (!this.cast) throw new Rejected(400, 'Fictional characters are unavailable.');
      if (this.store.one('SELECT 1 FROM independent_activity WHERE profile=? AND kind=? AND occurrence=?', profile, kind, occurrence)) {
        return { state: 'skipped', detail: 'An activity already exists for this occurrence.' };
      }
      const person = this.cast.addLocked(profile, 'routine:' + kind + ':' + occurrence, output);
      return this.activity(profile, kind, occurrence, { kind: 'fictional', title: 'Introduced ' + person.name, detail: person.description });
    }
    if (output?.kind === 'investigation') {
      if (!session.investigations) throw new Rejected(400, 'No investigation is available in this window.');
      if (this.store.one('SELECT 1 FROM independent_activity WHERE profile=? AND kind=? AND occurrence=?', profile, kind, occurrence)) {
        return { state: 'skipped', detail: 'An activity already exists for this occurrence.' };
      }
      const id = this.investigations.progressLocked(profile, output, session.investigations, kind + ':' + occurrence);
      this.store.run('INSERT INTO independent_activity VALUES (?,?,?,?,?,?)',
        profile, kind, occurrence, 'Investigation step', 'Recorded investigation step ' + id, output.basis);
      return { state: 'completed', detail: 'Recorded investigation step ' + id };
    }
    if (output?.kind !== 'project') return this.activity(profile, kind, occurrence, output);
    if (!session.projects) throw new Rejected(400, 'No project is available in this window.');
    if (this.store.one('SELECT 1 FROM independent_activity WHERE profile=? AND kind=? AND occurrence=?', profile, kind, occurrence)) {
      return { state: 'skipped', detail: 'An activity already exists for this occurrence.' };
    }
    const id = this.projects.progressLocked(profile, output, session.projects, kind + ':' + occurrence);
    const project = session.projects.projects.find(row => row.id === output.id);
    this.store.run('INSERT INTO independent_activity VALUES (?,?,?,?,?,?)',
      profile, kind, occurrence, project.title, 'Recorded project step ' + id, output.basis);
    return { state: 'completed', detail: 'Recorded project step ' + id };
  }
  target(profile) {
    const target = this.outreachTarget(profile);
    if (!target || !this.outbox?.transports.has(target) || !this.outbox.policy(profile).enabled) return null;
    if (this.presence?.current(profile)?.scope === 'private') return null;
    return target;
  }
  async autonomy({ profile, occurrence, zone = 'UTC' }) {
    const context = this.context(profile, occurrence);
    const session = this.workScopes(profile, occurrence, zone);
    context.canSuggestOutreach = Boolean(this.target(profile));
    const snapshot = JSON.stringify({ scene: context.scene, observations: context.observations, callbacks: context.callbacks, company: context.company,
      canSuggestOutreach: context.canSuggestOutreach, projects: session.projects?.projects, investigations: session.investigations?.investigations, pendingMissions: this.store.one("SELECT count(*) AS n FROM missions WHERE profile=? AND state='pending'", profile).n });
    const previous = this.store.one('SELECT snapshot,considered FROM autonomy_input WHERE profile=?', profile);
    if (previous?.snapshot === snapshot && occurrence - previous.considered < 4 * 3600000) {
      return { state: 'skipped', detail: 'No material background state changed.' };
    }
    const output = await this.personal(profile, 'autonomy', context, session);
    return this.store.transaction(() => {
      const result = this.recordLocked(profile, 'autonomy', occurrence, output, session);
      const target = context.canSuggestOutreach ? this.target(profile) : null;
      if (result.state === 'completed' && target && ['thought', 'fictional'].includes(output.kind) && output.outreach != null) {
        const { body, ttlHours } = output.outreach;
        if (!Number.isSafeInteger(ttlHours) || ttlHours < 1 || ttlHours > 8) throw new Rejected(400, 'Invalid outreach expiry.');
        this.outbox.queueLocked(profile, {
          key: 'autonomy:' + occurrence, target, body: text(body, 'Background message', 600), ttlHours,
        });
        result.detail += ' Queued one text for policy-controlled delivery.';
      }
      this.store.run(`INSERT INTO autonomy_input VALUES (?,?,?) ON CONFLICT(profile)
        DO UPDATE SET snapshot=excluded.snapshot,considered=excluded.considered`, profile, snapshot, occurrence);
      return result;
    });
  }
}

function view(row) {
  return { id: row.id, question: row.question, paths: JSON.parse(row.paths), state: row.state,
    created: row.created, updated: row.updated, result: JSON.parse(row.result), detail: row.detail };
}
