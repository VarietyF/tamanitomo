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
    store.run("UPDATE photos SET state='interrupted',finished=? WHERE state='generating'", store.clock());
  }
  list(profile) {
    this.store.profile(profile);
    return this.store.all(`SELECT id,provider,prompt,created,state,review,finished,type FROM photos
      WHERE profile=? ORDER BY created DESC,id LIMIT 100`, profile);
  }
  row(profile, id) {
    const row = this.store.one(`SELECT id,provider,prompt,created,state,review,finished,type
      FROM photos WHERE id=? AND profile=?`, id, profile);
    if (!row) throw new Rejected(404, 'Photo not found.');
    return row;
  }
  generate(profile, input) {
    this.store.profile(profile);
    const key = text(input.key, 'Request key', 128);
    const prompt = text(input.prompt, 'Image prompt', 4000);
    const provider = text(input.provider, 'Image provider', 80);
    const generation = this.store.transaction(() => {
      const current = this.store.one('SELECT id,provider,prompt FROM photos WHERE profile=? AND request_key=?', profile, key);
      if (current) {
        if (current.prompt !== prompt || current.provider !== provider) {
          throw new Rejected(409, 'Request key already names a different image.');
        }
        return { id: current.id, created: false };
      }
      if (!this.providers.has(provider)) throw new Rejected(400, 'Image provider is not configured.');
      if (this.store.one("SELECT 1 FROM photos WHERE profile=? AND state='generating'", profile)) {
        throw new Rejected(409, 'A photo is already generating for this companion.');
      }
      const id = randomUUID();
      this.store.run(`INSERT INTO photos(id,profile,request_key,provider,prompt,created,state,review)
        VALUES (?,?,?,?,?,?,'generating','unreviewed')`, id, profile, key, provider, prompt, this.store.clock());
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
  async stop() {
    for (const { controller } of this.inflight.values()) controller.abort();
    await Promise.allSettled([...this.inflight.values()].map(({ task }) => task));
  }
}
