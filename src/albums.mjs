import { randomUUID } from 'node:crypto';
import { imageLimit, imageType } from './image-providers.mjs';
import { Rejected, text } from './store.mjs';

export class Albums {
  constructor(store) {
    this.store = store;
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS albums (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), name TEXT NOT NULL,
        name_key TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE(profile,name_key), UNIQUE(profile,id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS album_images (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL, album TEXT NOT NULL, source TEXT,
        request_key TEXT NOT NULL, label TEXT NOT NULL, created INTEGER NOT NULL, type TEXT NOT NULL, image BLOB NOT NULL,
        FOREIGN KEY(profile,album) REFERENCES albums(profile,id), UNIQUE(album,request_key)
      ) STRICT;
    `);
  }
  profileAlbum(profile, id) {
    const row = this.store.one('SELECT id,name,created FROM albums WHERE profile=? AND id=?', profile, id);
    if (!row) throw new Rejected(404, 'Album not found.');
    return row;
  }
  list(profile) {
    this.store.profile(profile);
    return this.store.all(`SELECT a.id,a.name,a.created,(SELECT count(*) FROM album_images i WHERE i.album=a.id) AS images
      FROM albums a WHERE a.profile=? ORDER BY a.name_key`, profile);
  }
  listImages(profile, album) {
    this.profileAlbum(profile, album);
    return this.store.all(`SELECT id,source,label,created,type,length(image) AS bytes FROM album_images
      WHERE profile=? AND album=? ORDER BY created DESC,rowid DESC LIMIT 100`, profile, album);
  }
  album(profile, input) {
    this.store.profile(profile);
    const name = text(input, 'Album name', 61);
    if (!/^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u.test(name)) throw new Rejected(400, 'Use letters, numbers, spaces, hyphens, or underscores.');
    const key = name.normalize('NFKC').toLowerCase();
    this.store.run('INSERT INTO albums VALUES (?,?,?,?,?) ON CONFLICT(profile,name_key) DO NOTHING',
      randomUUID(), profile, name, key, this.store.clock());
    return this.store.one('SELECT id,name,created FROM albums WHERE profile=? AND name_key=?', profile, key);
  }
  favorite(profile, photo, input) {
    return this.store.transaction(() => {
      const album = this.album(profile, input.album || 'Favorites');
      const key = 'photo:' + photo;
      const previous = this.store.one('SELECT id,album,source,label,created,type FROM album_images WHERE album=? AND request_key=?', album.id, key);
      if (previous) return previous;
      const row = this.store.one('SELECT state,review FROM photos WHERE profile=? AND id=?', profile, photo);
      if (!row) throw new Rejected(404, 'Photo not found.');
      if (row.state !== 'ready' || row.review !== 'approved') throw new Rejected(409, 'Approve the photo before keeping it.');
      this.store.run(`INSERT INTO album_images SELECT ?,profile,?,id,?,substr(prompt,1,160),?,type,image
        FROM photos WHERE profile=? AND id=? ON CONFLICT(album,request_key) DO NOTHING`,
      randomUUID(), album.id, key, this.store.clock(), profile, photo);
      return this.store.one('SELECT id,album,source,label,created,type FROM album_images WHERE album=? AND request_key=?', album.id, key);
    });
  }
  upload(profile, album, { name, key, bytes }) {
    this.profileAlbum(profile, album);
    const label = text(name, 'Image name', 160);
    const request = 'upload:' + text(key, 'Request key', 128);
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > imageLimit) throw new Rejected(400, 'Choose a supported image.');
    let type;
    try { type = imageType(bytes); } catch { throw new Rejected(400, 'Choose a PNG, JPEG, or WebP image.'); }
    return this.store.transaction(() => {
      const saved = this.store.one('SELECT id,album,label,type,image,created FROM album_images WHERE album=? AND request_key=?', album, request);
      if (saved) {
        if (saved.label !== label || !bytes.equals(Buffer.from(saved.image))) throw new Rejected(409, 'Request key already names a different image.');
        const { image: _, ...metadata } = saved;
        return metadata;
      }
      const result = { id: randomUUID(), album, label, type, created: this.store.clock() };
      this.store.run('INSERT INTO album_images VALUES (?,?,?,NULL,?,?,?,?,?)',
        result.id, profile, album, request, label, result.created, type, bytes);
      return result;
    });
  }
  bytes(profile, album, id) {
    const row = this.store.one('SELECT type,image FROM album_images WHERE profile=? AND album=? AND id=?', profile, album, id);
    if (!row) throw new Rejected(404, 'Album image not found.');
    return row;
  }
}
