import { createHash, randomUUID } from 'node:crypto';
import { imageType } from './image-providers.mjs';
import { Rejected, text } from './store.mjs';

export const chatImageLimit = 3 * 1024 * 1024;
const age = 86400000;
export function attachmentIds(value = []) {
  if (!Array.isArray(value) || value.length > 3 || new Set(value).size !== value.length ||
      value.some(id => typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id))) {
    throw new Rejected(400, 'Choose up to three distinct uploaded images.');
  }
  return value;
}

export class Attachments {
  constructor(store) {
    this.store = store;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_attachments (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), request_key TEXT NOT NULL,
        name TEXT NOT NULL, type TEXT NOT NULL, sha TEXT NOT NULL, data BLOB NOT NULL, created INTEGER NOT NULL,
        UNIQUE(profile,request_key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS operation_attachments (
        operation TEXT NOT NULL REFERENCES operations(id), attachment TEXT NOT NULL REFERENCES chat_attachments(id),
        position INTEGER NOT NULL, PRIMARY KEY(operation,position), UNIQUE(operation,attachment)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS attachments_by_upload ON operation_attachments(attachment);
    `);
  }
  async upload(profile, input) {
    this.store.profile(profile);
    const key = text(input.key, 'Request key', 128);
    const name = text(input.name, 'Image name', 160);
    const bytes = input.bytes;
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > chatImageLimit) throw new Rejected(400, 'Choose an image up to 3 MiB.');
    let type;
    try { type = imageType(bytes); } catch { throw new Rejected(400, 'Choose a PNG, JPEG, or WebP image.'); }
    const sha = createHash('sha256').update(bytes).digest('hex');
    const { resizeImage } = await import('@earendil-works/pi-coding-agent');
    const processed = await resizeImage(bytes, type, { maxWidth: 2000, maxHeight: 2000, maxBytes: 4194304 });
    if (!processed) throw new Rejected(400, 'The image could not be decoded.');
    const data = Buffer.from(processed.data, 'base64');
    type = processed.mimeType;
    return this.store.transaction(() => {
      const now = this.store.clock();
      this.store.run(`DELETE FROM chat_attachments WHERE profile=? AND created<?
        AND NOT EXISTS (SELECT 1 FROM operation_attachments WHERE attachment=chat_attachments.id)`, profile, now - age);
      const old = this.store.one('SELECT id,name,type,sha,length(data) AS bytes FROM chat_attachments WHERE profile=? AND request_key=?',
        profile, key);
      if (old) {
        if (old.name !== name || old.sha !== sha) throw new Rejected(409, 'Request key already names a different upload.');
        const { sha: _, ...meta } = old;
        return meta;
      }
      const pending = this.store.one(`SELECT count(*) AS total FROM chat_attachments a WHERE profile=?
        AND NOT EXISTS (SELECT 1 FROM operation_attachments WHERE attachment=a.id)`, profile);
      if (pending.total >= 16) throw new Rejected(409, 'Too many unused uploads. Attach or discard an image first.');
      const id = randomUUID();
      this.store.run('INSERT INTO chat_attachments VALUES (?,?,?,?,?,?,?,?)', id, profile, key, name, type, sha, data, now);
      return { id, name, type, bytes: data.length };
    });
  }
  select(profile, ids) {
    let total = 0;
    for (const id of ids) {
      const row = this.store.one(`SELECT length(a.data) AS bytes FROM chat_attachments a
        WHERE a.profile=? AND a.id=? AND (a.created>=? OR EXISTS(SELECT 1 FROM operation_attachments WHERE attachment=a.id))`,
      profile, id, this.store.clock() - age);
      if (!row) throw new Rejected(404, 'Uploaded image not found or expired.');
      total += row.bytes;
    }
    if (total > 6 * 1024 * 1024) throw new Rejected(413, 'Images must total at most 6 MiB per turn.');
  }
  link(operation, ids) {
    for (const [position, id] of ids.entries()) this.store.run('INSERT INTO operation_attachments VALUES (?,?,?)', operation, id, position);
  }
  linked(operation) {
    return this.store.all(`SELECT a.id,a.name,a.type FROM operation_attachments o JOIN chat_attachments a ON a.id=o.attachment
      WHERE o.operation=? ORDER BY o.position`, operation);
  }
  digests(operation) {
    return this.store.all(`SELECT a.sha FROM operation_attachments o JOIN chat_attachments a ON a.id=o.attachment
      WHERE o.operation=? ORDER BY o.position`, operation).map(row => row.sha);
  }
  images(profile, operation) {
    return this.store.all(`SELECT a.type,a.data FROM operation_attachments o JOIN chat_attachments a ON a.id=o.attachment
      WHERE o.operation=? AND a.profile=? ORDER BY o.position`, operation, profile)
      .map(row => ({ type: 'image', mimeType: row.type, data: Buffer.from(row.data).toString('base64') }));
  }
  get(profile, id) {
    const row = this.store.one('SELECT type,data FROM chat_attachments WHERE id=? AND profile=?', id, profile);
    if (!row) throw new Rejected(404, 'Image not found.');
    return row;
  }
  discard(profile, id) {
    const result = this.store.run(`DELETE FROM chat_attachments WHERE id=? AND profile=?
      AND NOT EXISTS (SELECT 1 FROM operation_attachments WHERE attachment=chat_attachments.id)`, id, profile);
    if (!result.changes) throw new Rejected(404, 'Unused image not found.');
  }
}
