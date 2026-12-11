import { randomUUID } from 'node:crypto';
import { Rejected, text } from './store.mjs';
import { imageLimit, imageType } from './image-providers.mjs';

export class Photos {
  constructor(store, { providers = new Map(), timeoutMs = 120000 } = {}) {
    this.store = store;
    this.providers = providers;
    this.timeoutMs = timeoutMs;
    this.inflight = new Map();
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS photos (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), request_key TEXT NOT NULL,
        provider TEXT NOT NULL, prompt TEXT NOT NULL, created INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('generating','ready','failed','interrupted')),
        review TEXT NOT NULL CHECK(review IN ('unreviewed','approved','held')), finished INTEGER,
        type TEXT, image BLOB, UNIQUE(profile,request_key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS photo_profile ON photos(profile,created);
      CREATE UNIQUE INDEX IF NOT EXISTS photo_active ON photos(profile) WHERE state='generating';
    `);
    if (!store.all('PRAGMA table_info(photos)').some(row => row.name === 'origin')) {
      store.db.exec("ALTER TABLE photos ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual';");
    }
    store.db.exec(`CREATE TABLE IF NOT EXISTS timeline_policy (
      profile TEXT PRIMARY KEY REFERENCES profiles(id), enabled INTEGER NOT NULL,
      provider TEXT NOT NULL, retention_days INTEGER NOT NULL, budget_bytes INTEGER NOT NULL
    ) STRICT;`);
    store.db.exec(`CREATE TABLE IF NOT EXISTS timeline_attempts (
      profile TEXT NOT NULL REFERENCES profiles(id), request_key TEXT NOT NULL, created INTEGER NOT NULL,
      PRIMARY KEY(profile,request_key)
    ) STRICT;
    INSERT OR IGNORE INTO timeline_attempts SELECT profile,request_key,created FROM photos WHERE origin='timeline';`);
    store.run("UPDATE photos SET state='interrupted',finished=? WHERE state='generating'", store.clock());
  }
  list(profile) {
    this.store.profile(profile);
    return this.store.all(`SELECT id,provider,prompt,created,state,review,finished,type,origin FROM photos
      WHERE profile=? ORDER BY created DESC,id LIMIT 100`, profile);
  }
  row(profile, id) {
    const row = this.store.one(`SELECT id,provider,prompt,created,state,review,finished,type
      FROM photos WHERE id=? AND profile=?`, id, profile);
    if (!row) throw new Rejected(404, 'Photo not found.');
    return row;
  }
  generate(profile, input, origin = 'manual') {
    this.store.profile(profile);
    const key = text(input.key, 'Request key', 128);
    if (!['manual', 'timeline'].includes(origin)) throw new Error('Invalid photo origin.');
    if (origin === 'manual' && key.startsWith('timeline:')) throw new Rejected(400, 'Choose a different image request key.');
    const prompt = text(input.prompt, 'Image prompt', 4000);
    const provider = text(input.provider, 'Image provider', 80);
    const generation = this.store.transaction(() => {
      const current = this.store.one('SELECT id,provider,prompt,origin FROM photos WHERE profile=? AND request_key=?', profile, key);
      if (current) {
        if (current.prompt !== prompt || current.provider !== provider || current.origin !== origin) {
          throw new Rejected(409, 'Request key already names a different image.');
        }
        return { id: current.id, created: false };
      }
      if (!this.providers.has(provider)) throw new Rejected(400, 'Image provider is not configured.');
      if (this.store.one("SELECT 1 FROM photos WHERE profile=? AND state='generating'", profile)) {
        throw new Rejected(409, 'A photo is already generating for this companion.');
      }
      const id = randomUUID();
      if (origin === 'timeline') this.store.run('INSERT INTO timeline_attempts VALUES (?,?,?)', profile, key, this.store.clock());
      this.store.run(`INSERT INTO photos(id,profile,request_key,provider,prompt,created,state,review,origin)
        VALUES (?,?,?,?,?,?,'generating','unreviewed',?)`, id, profile, key, provider, prompt, this.store.clock(), origin);
      return { id, created: true };
    });
    if (generation.created) {
      const controller = new AbortController();
      const task = this.execute(generation.id, provider, prompt, controller.signal);
      this.inflight.set(generation.id, { controller, task });
      void task.then(() => this.inflight.delete(generation.id), () => this.inflight.delete(generation.id));
    }
    return this.row(profile, generation.id);
  }
  async execute(id, provider, prompt, cancelled) {
    const signal = AbortSignal.any([cancelled, AbortSignal.timeout(this.timeoutMs)]);
    try {
      const image = await this.providers.get(provider)({ prompt, signal });
      signal.throwIfAborted();
      if (!Buffer.isBuffer(image) || image.length > imageLimit) throw new Error('Unsupported image size.');
      const type = imageType(image);
      this.store.run("UPDATE photos SET state='ready',finished=?,type=?,image=? WHERE id=? AND state='generating'",
        this.store.clock(), type, image, id);
    } catch {
      this.store.run("UPDATE photos SET state=?,finished=? WHERE id=? AND state='generating'",
        cancelled.aborted ? 'interrupted' : 'failed', this.store.clock(), id);
    }
  }
  bytes(profile, id, preview = false) {
    const row = this.store.one(`SELECT image,type,state,review FROM photos WHERE id=? AND profile=?`, id, profile);
    if (!row || row.state !== 'ready') throw new Rejected(404, 'Photo not available.');
    if (row.review !== 'approved' && !preview) throw new Rejected(409, 'Review this photo before use.');
    return { type: row.type, image: row.image };
  }
  review(profile, id, choice) {
    if (!['approved', 'held'].includes(choice)) throw new Rejected(400, 'Choose approve or hold.');
    if (this.row(profile, id).state !== 'ready') throw new Rejected(409, 'Wait for the photo before reviewing.');
    this.store.run('UPDATE photos SET review=? WHERE id=? AND profile=?', choice, id, profile);
    return this.row(profile, id);
  }
  timelinePolicy(profile) {
    this.store.profile(profile);
    return this.store.one('SELECT * FROM timeline_policy WHERE profile=?', profile) ??
      { profile, enabled: 0, provider: '', retention_days: 30, budget_bytes: 256 * 1024 * 1024 };
  }
  configureTimeline(profile, input) {
    this.store.profile(profile);
    const { enabled, provider, retentionDays, budgetMiB } = input;
    if (typeof enabled !== 'boolean' || typeof provider !== 'string' || (enabled && !this.providers.has(provider)) ||
        !Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 365 ||
        !Number.isInteger(budgetMiB) || budgetMiB < 16 || budgetMiB > 8192) {
      throw new Rejected(400, 'Choose a configured provider, valid retention days, and a storage budget.');
    }
    this.store.run(`INSERT INTO timeline_policy VALUES (?,?,?,?,?) ON CONFLICT(profile)
      DO UPDATE SET enabled=excluded.enabled,provider=excluded.provider,retention_days=excluded.retention_days,
      budget_bytes=excluded.budget_bytes`, profile, Number(enabled), provider, retentionDays, budgetMiB * 1024 * 1024);
    return this.timelinePolicy(profile);
  }
  capture({ profile, occurrence, presence }) {
    const policy = this.timelinePolicy(profile);
    if (!policy.enabled || !this.providers.has(policy.provider)) {
      return { state: 'skipped', detail: 'Automatic photos are off or the provider is unavailable.' };
    }
    const scene = presence.current(profile);
    if (!scene || scene.scope !== 'public' || scene.phase !== 'awake' ||
        scene.at > occurrence || scene.at < occurrence - 24 * 3600000) {
      return { state: 'skipped', detail: 'There is no recent public, awake scene to photograph.' };
    }
    const key = 'timeline:' + scene.id;
    if (this.store.one('SELECT 1 FROM timeline_attempts WHERE profile=? AND request_key=?', profile, key)) {
      return { state: 'skipped', detail: 'The current episode already has a photo request.' };
    }
    if (this.store.one("SELECT 1 FROM photos WHERE profile=? AND state='generating'", profile)) {
      return { state: 'skipped', detail: 'A photo is already being generated.' };
    }
    const wardrobe = new Map(presence.clothes(profile).map(row => [row.id, row.name]));
    const prompt = 'Illustrate a fictional companion scene. Activity: ' + scene.activity +
      '\nLocation: ' + scene.location + '\nOutfit: ' + scene.outfit.map(id => wardrobe.get(id)).filter(Boolean).join(', ');
    const photo = this.generate(profile, { key, provider: policy.provider, prompt }, 'timeline');
    return (this.inflight.get(photo.id)?.task ?? Promise.resolve()).then(() => {
      return this.row(profile, photo.id).state === 'ready'
        ? { state: 'completed', detail: 'Generated a timeline photo for review.' }
        : { state: 'failed', detail: 'The timeline generator did not finish.' };
    });
  }
  cleanup({ profile, occurrence }) {
    const policy = this.timelinePolicy(profile);
    return this.store.transaction(() => {
      const oldest = occurrence - policy.retention_days * 24 * 3600000;
      let removed = Number(this.store.run(`DELETE FROM photos WHERE profile=? AND origin='timeline'
        AND state<>'generating' AND created<?`, profile, oldest).changes);
      const photos = this.store.all(`SELECT id,length(image) AS bytes FROM photos
        WHERE profile=? AND origin='timeline' AND state='ready' ORDER BY created DESC,rowid DESC`, profile);
      let retained = 0;
      for (const photo of photos) {
        retained += photo.bytes;
        if (retained > policy.budget_bytes) {
          this.store.run('DELETE FROM photos WHERE id=?', photo.id);
          removed++;
        }
      }
      return removed ? { state: 'completed', detail: `Removed ${removed} timeline entries under the retention policy.` }
        : { state: 'skipped', detail: 'Timeline photos are within their retention policy.' };
    });
  }
  async stop() {
    for (const { controller } of this.inflight.values()) controller.abort();
    await Promise.allSettled([...this.inflight.values()].map(({ task }) => task));
  }
}
