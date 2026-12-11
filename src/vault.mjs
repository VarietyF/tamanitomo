import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Rejected } from './store.mjs';

const noteLimit = 1024 * 1024;
const rootId = /^[a-f0-9-]{36}$/;
const segment = /^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,79}$/u;
const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const digest = value => createHash('sha256').update(value).digest('hex');

function parse(path) {
  if (typeof path !== 'string' || path.length > 420) throw new Rejected(400, 'Invalid vault path.');
  const parts = path.split('/');
  if (parts.length > 8 || parts.some(p => !segment.test(p) || p.endsWith('.') || p.endsWith(' ') || reserved.test(p))) {
    throw new Rejected(400, 'Use ordinary vault note and folder names.');
  }
  return parts;
}

function isNote(name) {
  return segment.test(name) && !reserved.test(name) && name.toLowerCase().endsWith('.md');
}

async function folder(path, create = false) {
  if (create) {
    await mkdir(path, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  let info;
  try { info = await lstat(path); }
  catch (error) {
    if (error.code === 'ENOENT') throw new Rejected(404, 'Vault folder not found.');
    throw error;
  }
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Rejected(400, 'Invalid vault folder.');
}

async function note(path) {
  let fd;
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) throw new Rejected(400, 'Invalid vault note.');
    fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const stat = await fd.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Rejected(400, 'Invalid vault note.');
    if (stat.size > noteLimit) throw new Rejected(413, 'Vault note exceeds the size limit.');
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > stat.size) throw new Rejected(409, 'Vault note changed. Reload before continuing.');
    const content = bytes.subarray(0, offset);
    return { content: new TextDecoder('utf-8', { fatal: true }).decode(content), version: digest(content) };
  } catch (error) {
    if (error.code === 'ENOENT') throw new Rejected(404, 'Vault note not found.');
    if (error.code === 'ELOOP' || error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') {
      throw new Rejected(400, 'Invalid vault note.');
    }
    throw error;
  } finally { await fd?.close(); }
}

export function createVault(directory, store) {
  const root = join(directory, 'vault');
  const locks = new Map();
  store.db.exec(`CREATE TABLE IF NOT EXISTS vault_shares (
    profile TEXT NOT NULL REFERENCES profiles(id), path TEXT NOT NULL, version TEXT NOT NULL,
    PRIMARY KEY(profile,path)
  ) STRICT`);

  async function profileRoot(id, create = true) {
    if (!rootId.test(id)) throw new Rejected(404, 'Profile not found.');
    store.profile(id);
    await folder(root, create);
    const home = join(root, id);
    await folder(home, create);
    return home;
  }

  async function locate(id, path, create = false) {
    const parts = parse(path);
    const name = parts.pop();
    if (!isNote(name)) throw new Rejected(400, 'Choose a Markdown note.');
    let home = await profileRoot(id);
    for (const part of parts) {
      home = join(home, part);
      await folder(home, create);
    }
    return join(home, name);
  }

  function serialized(key, work) {
    const before = locks.get(key);
    const task = Promise.resolve(before).catch(() => undefined).then(work);
    locks.set(key, task);
    return task.finally(() => { if (locks.get(key) === task) locks.delete(key); });
  }

  async function *entries(home, parts = []) {
    const children = await readdir(join(home, ...parts), { withFileTypes: true });
    for (const entry of children.sort((a, b) => a.name.localeCompare(b.name))) {
      const current = [...parts, entry.name];
      const usable = segment.test(entry.name) && !reserved.test(entry.name) && !/[. ]$/.test(entry.name);
      yield usable && entry.isFile() && isNote(entry.name) ? current.join('/') : null;
      if (usable && entry.isDirectory() && current.length < 8) yield* entries(home, current);
    }
  }

  return {
    root: profileRoot,
    async list(id) {
      const notes = [];
      let visited = 0;
      for await (const path of entries(await profileRoot(id))) {
        if (path) notes.push(path);
        if (++visited >= 2000 || notes.length >= 1000) break;
      }
      return notes;
    },
    async *files(id) {
      const home = await profileRoot(id, false).catch(error => {
        if (error instanceof Rejected && error.status === 404) return null;
        throw error;
      });
      if (home) for await (const path of entries(home)) if (path) yield path;
    },
    async read(id, path) {
      return note(await locate(id, path));
    },
    shared(id, path, version) {
      return Boolean(store.one('SELECT 1 FROM vault_shares WHERE profile=? AND path=? AND version=?', id, path, version));
    },
    share(id, path, input) {
      parse(path);
      if (typeof input.enabled !== 'boolean') throw new Rejected(400, 'Specify whether to share this note version.');
      return serialized(id + '/' + path.toLowerCase(), async () => {
        const current = await note(await locate(id, path));
        if (input.enabled && current.version !== input.version) throw new Rejected(409, 'Reload the note before sharing.');
        if (input.enabled) {
          store.run(`INSERT INTO vault_shares VALUES (?,?,?) ON CONFLICT(profile,path)
            DO UPDATE SET version=excluded.version`, id, path, current.version);
        } else store.run('DELETE FROM vault_shares WHERE profile=? AND path=?', id, path);
        return { shared: input.enabled };
      });
    },
    hasShared(id) {
      return Boolean(store.one('SELECT 1 FROM vault_shares WHERE profile=? LIMIT 1', id));
    },
    findShared(id, query) {
      const term = query.normalize('NFKC').toLowerCase();
      return store.all('SELECT path FROM vault_shares WHERE profile=? ORDER BY path', id)
        .map(row => row.path).filter(path => path.normalize('NFKC').toLowerCase().includes(term)).slice(0, 6);
    },
    async readShared(id, path) {
      if (typeof path !== 'string') throw new Rejected(400, 'A vault path is required.');
      const allowed = store.one('SELECT version FROM vault_shares WHERE profile=? AND path=?', id, path);
      if (!allowed) throw new Rejected(404, 'No shared note at that path.');
      const current = await note(await locate(id, path));
      if (current.version !== allowed.version || !this.shared(id, path, allowed.version)) {
        throw new Rejected(404, 'No shared note at that path.');
      }
      return current;
    },
    write(id, path, input) {
      parse(path);
      if (typeof input.content !== 'string' || Buffer.byteLength(input.content) > noteLimit) {
        throw new Rejected(400, 'Supply a UTF-8 note of at most 1 MiB.');
      }
      if (input.version !== null && !/^[a-f0-9]{64}$/.test(input.version ?? '')) {
        throw new Rejected(400, 'Supply the current note version, or null to create one.');
      }
      return serialized(id + '/' + path.toLowerCase(), async () => {
        const file = await locate(id, path, input.version === null);
        const current = await note(file).catch(error => {
          if (error instanceof Rejected && error.status === 404) return null;
          throw error;
        });
        if ((current?.version ?? null) !== input.version) throw new Rejected(409, 'Vault note changed. Reload before saving.');
        const tmp = join(file.slice(0, -basename(file).length), '.edit-' + randomUUID());
        const fd = await open(tmp, 'wx', 0o600);
        try {
          try { await fd.writeFile(input.content); await fd.sync(); }
          finally { await fd.close(); }
          await rename(tmp, file);
          const version = digest(input.content);
          store.run('DELETE FROM vault_shares WHERE profile=? AND path=? COLLATE NOCASE AND version<>?', id, path, version);
        } finally { await rm(tmp, { force: true }); }
        return { version: digest(input.content) };
      });
    },
  };
}
