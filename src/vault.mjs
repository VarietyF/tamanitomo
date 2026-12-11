import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { join, basename, posix } from 'node:path';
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
    return { content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content), version: digest(content) };
  } catch (error) {
    if (error.code === 'ENOENT') throw new Rejected(404, 'Vault note not found.');
    if (error.code === 'ELOOP' || error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') {
      throw new Rejected(400, 'Invalid vault note.');
    }
    throw error;
  } finally { await fd?.close(); }
}

export function createVault(directory, store, { restoring = false } = {}) {
  const root = join(directory, 'vault');
  const locks = new Map();
  store.db.exec(`CREATE TABLE IF NOT EXISTS vault_shares (
    profile TEXT NOT NULL REFERENCES profiles(id), path TEXT NOT NULL, version TEXT NOT NULL,
    PRIMARY KEY(profile,path)
  ) STRICT`);

  store.db.exec(`CREATE TABLE IF NOT EXISTS vault_moves (
    profile TEXT NOT NULL REFERENCES profiles(id), request_key TEXT NOT NULL, id TEXT NOT NULL UNIQUE,
    source TEXT NOT NULL, destination TEXT NOT NULL, version TEXT NOT NULL, plan TEXT NOT NULL, finished INTEGER,
    PRIMARY KEY(profile,request_key)
  ) STRICT`);

  store.db.exec(`CREATE TABLE IF NOT EXISTS vault_file_actions (
    profile TEXT NOT NULL REFERENCES profiles(id), request_key TEXT NOT NULL, id TEXT NOT NULL UNIQUE,
    path TEXT NOT NULL, destination TEXT, version TEXT NOT NULL, content TEXT,
    state TEXT NOT NULL CHECK(state IN ('copying','copied','trashing','trashed','restoring','restored')),
    created INTEGER NOT NULL, PRIMARY KEY(profile,request_key)
  ) STRICT`);

  async function profileRoot(id, create = true) {
    if (!rootId.test(id)) throw new Rejected(404, 'Profile not found.');
    store.profile(id);
    await folder(root, create);
    const home = join(root, id);
    await folder(home, create);
    return home;
  }

  async function locateParent(id, relative, create = false) {
    const parts = parse(relative);
    const name = parts.pop();
    let home = await profileRoot(id);
    for (const part of parts) {
      home = join(home, part);
      await folder(home, create);
    }
    return join(home, name);
  }

  async function locate(id, path, create = false) {
    if (!isNote(parse(path).at(-1))) throw new Rejected(400, 'Choose a Markdown note.');
    return locateParent(id, path, create);
  }

  async function inspectPath(file) {
    try { return await lstat(file); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function folderNotes(home, relative, destination = relative) {
    const notes = [];
    let visited = 0;
    async function visit(directory, prefix) {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (++visited > 4000) throw new Rejected(413, 'This folder contains too many items to move.');
        if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) {
          throw new Rejected(400, 'Remove symbolic links or special files from the folder before moving it.');
        }
        const file = join(directory, entry.name);
        const path = prefix + '/' + entry.name;
        if (entry.isDirectory()) {
          if (parse(destination + path.slice(relative.length)).length >= 8) {
            throw new Rejected(400, 'The move would exceed seven folder levels.');
          }
          await visit(file, path);
        }
        if (entry.isFile() && isNote(entry.name)) {
          parse(path);
          notes.push({ path, version: (await note(file)).version });
        }
      }
    }
    await visit(home, relative);
    return notes.toSorted((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  }

  async function placeFolder(id, row, notes) {
    const old = await locateParent(id, row.source).catch(error => {
      if (error instanceof Rejected && error.status === 404) return null;
      throw error;
    });
    const target = await locateParent(id, row.destination, true);
    const markerName = '.move-tree-' + row.id;
    const sourceInfo = old && await inspectPath(old);
    const destInfo = await inspectPath(target);
    if (!sourceInfo && destInfo?.isDirectory() && !destInfo.isSymbolicLink()) {
      if ((await currentNote(join(target, markerName)))?.content === row.id) return join(target, markerName);
    }
    if (!sourceInfo?.isDirectory() || sourceInfo.isSymbolicLink() || destInfo) {
      throw new Rejected(409, 'The source or destination folder changed. Check both paths before retrying.');
    }
    if (JSON.stringify(await folderNotes(old, row.source)) !== JSON.stringify(notes)) {
      throw new Rejected(409, 'A note in the source folder changed. Check it before retrying.');
    }
    const marker = join(old, markerName);
    const temporary = marker + '.pending';
    await rm(temporary, { force: true });
    const existing = await currentNote(marker);
    if (existing && existing.content !== row.id) throw new Rejected(409, 'Invalid folder move marker.');
    if (!existing) await saveBytes(marker, row.id, temporary, false);
    if (await inspectPath(target)) throw new Rejected(409, 'The destination folder already exists.');
    await rename(old, target);
    return join(target, markerName);
  }

  function serialized(key, work) {
    const before = locks.get(key);
    const task = Promise.resolve(before).catch(() => undefined).then(work);
    locks.set(key, task);
    return task.finally(() => { if (locks.get(key) === task) locks.delete(key); });
  }

  async function currentNote(file) {
    try { return await note(file); }
    catch (error) {
      if (error instanceof Rejected && error.status === 404) return null;
      throw error;
    }
  }

  async function saveBytes(file, content, tmp, replace = true) {
    const fd = await open(tmp, 'wx', 0o600);
    try {
      try { await fd.writeFile(content); await fd.sync(); }
      finally { await fd.close(); }
      if (replace) await rename(tmp, file);
      else {
        try { await link(tmp, file); }
        catch (error) {
          if (error.code === 'EEXIST') throw new Rejected(409, 'A vault item already exists at the destination.');
          throw error;
        }
      }
    } finally { await rm(tmp, { force: true }); }
  }

  function assertIdle(id) {
    if (restoring) return;
    if (store.one('SELECT 1 FROM vault_moves WHERE profile=? AND finished IS NULL', id)) {
      throw new Rejected(409, 'Resume the unfinished vault move before making other vault changes.');
    }
    if (store.one(`SELECT 1 FROM vault_file_actions WHERE profile=? AND state IN ('copying','trashing','restoring')`, id)) {
      throw new Rejected(409, 'Resume the unfinished vault action before making other vault changes.');
    }
  }

  function discardShare(id, path) {
    store.run('DELETE FROM vault_shares WHERE profile=? AND path=? COLLATE NOCASE', id, path);
  }

  async function finishFileAction(row) {
    if (row.state === 'trashing') {
      const file = await locate(row.profile, row.path).catch(error => {
        if (error instanceof Rejected && error.status === 404) return null;
        throw error;
      });
      const saved = file && await currentNote(file);
      if (saved && saved.version !== row.version) throw new Rejected(409, 'The note changed. Check it before retrying trash.');
      if (saved) await rm(file);
      store.run("UPDATE vault_file_actions SET state='trashed' WHERE id=?", row.id);
    }
    if (row.state === 'copying' || row.state === 'restoring') {
      const copying = row.state === 'copying';
      const target = copying ? row.destination : row.path;
      const file = await locate(row.profile, target, true);
      const tmp = join(file.slice(0, -basename(file).length), '.file-' + row.id);
      await rm(tmp, { force: true });
      const saved = await currentNote(file);
      if (saved && saved.version !== row.version) {
        if (!copying) store.run("UPDATE vault_file_actions SET state='trashed' WHERE id=?", row.id);
        throw new Rejected(409, 'A vault item already exists at the destination.');
      }
      if (!saved) await saveBytes(file, row.content, tmp, false);
      store.run('UPDATE vault_file_actions SET state=?,content=NULL WHERE id=?', copying ? 'copied' : 'restored', row.id);
    }
    if (row.state === 'copying' || row.state === 'copied') return { duplicated: row.destination, version: row.version };
    if (row.state === 'restoring' || row.state === 'restored') return { restored: row.path, version: row.version };
    return { trashed: row.path, id: row.id };
  }

  function snapshotAction(id, input, copying) {
    const { path, version, key } = input;
    if (!isNote(parse(path).at(-1)) || !/^[a-f0-9]{64}$/.test(version ?? '') ||
        typeof key !== 'string' || !/^[!-~]{1,128}$/.test(key)) {
      throw new Rejected(400, 'Supply a Markdown path, saved note version, and request key.');
    }
    return serialized(id, async () => {
      store.profile(id);
      const prior = store.one('SELECT * FROM vault_file_actions WHERE profile=? AND request_key=?', id, key);
      if (prior) {
        if (prior.path !== path || prior.version !== version || copying !== Boolean(prior.destination)) {
          throw new Rejected(409, 'Request key already names a different vault action.');
        }
        if (!copying && ['restoring','restored'].includes(prior.state)) return { trashed: prior.path, id: prior.id };
        return finishFileAction(prior);
      }
      assertIdle(id);
      const source = await note(await locate(id, path));
      if (source.version !== version) throw new Rejected(409, 'Vault note changed. Reload before continuing.');
      let destination = null;
      if (copying) {
        const { name, ext, dir } = posix.parse(path);
        const home = await locate(id, path);
        const siblingNames = new Set((await readdir(join(home, '..'))).map(value => value.normalize('NFKC').toLowerCase()));
        for (let n = 1; n <= 1000; n++) {
          const label = n === 1 ? ' copy' : ' copy ' + n;
          const room = Math.min(80, 420 - (dir ? dir.length + 1 : 0)) - ext.length - label.length;
          if (room < 1) break;
          const file = name.slice(0, room).toWellFormed().replace(/\uFFFD$/u, '') + label + ext;
          if (!siblingNames.has(file.normalize('NFKC').toLowerCase())) {
            destination = posix.join(dir, file);
            parse(destination);
            break;
          }
        }
        if (!destination) throw new Rejected(409, 'Choose a different source. This note already has too many copies.');
      }
      const row = { id: randomUUID(), profile: id, path, destination, version, content: source.content,
        state: copying ? 'copying' : 'trashing' };
      store.transaction(() => {
        store.run('INSERT INTO vault_file_actions VALUES (?,?,?,?,?,?,?,?,?)', id, key, row.id, path,
          destination, version, row.content, row.state, store.clock());
        discardShare(id, destination ?? path);
      });
      return finishFileAction(row);
    });
  }

  async function finishMove(id, row) {
    const { updates, rewritten, ambiguous, notes } = JSON.parse(row.plan);
    if (row.finished === null) {
      const folderMove = row.version === 'folder';
      const marker = folderMove ? await placeFolder(id, row, notes) : null;
      const source = folderMove ? null : await locate(id, row.source);
      const old = source && await currentNote(source);
      if (old && old.version !== row.version) {
        throw new Rejected(409, 'The source note changed during the move. Check it before retrying.');
      }
      for (const [index, edit] of updates.entries()) {
        const file = await locate(id, edit.dest, edit.source !== edit.dest);
        const tmp = join(file.slice(0, -basename(file).length), '.move-' + row.id + '-' + index);
        await rm(tmp, { force: true });
        const saved = await currentNote(file);
        if (saved?.version === digest(edit.content)) continue;
        const expected = folderMove || edit.source === edit.dest ? edit.version : null;
        if ((saved?.version ?? null) !== expected) {
          throw new Rejected(409, 'A vault note changed during the move. Check ' + edit.dest + ' before retrying.');
        }
        await saveBytes(file, edit.content, tmp, expected !== null);
      }
      const remaining = source && await currentNote(source);
      if (remaining) {
        if (remaining.version !== row.version) throw new Rejected(409, 'The source note changed during the move. Check it before retrying.');
        await rm(source);
      }
      store.run("UPDATE vault_moves SET finished=?, plan=? WHERE id=?", store.clock(),
        JSON.stringify({ rewritten, ambiguous }), row.id);
      if (marker) await rm(marker, { force: true });
    }
    return { path: row.destination, rewritten, ambiguous };
  }

  async function *entries(home, parts = []) {
    const children = await readdir(join(home, ...parts), { withFileTypes: true });
    for (const entry of children.sort((a, b) => a.name.localeCompare(b.name))) {
      const current = [...parts, entry.name];
      const usable = segment.test(entry.name) && !reserved.test(entry.name) && !/[. ]$/.test(entry.name);
      const relative = current.join('/');
      const path = usable && relative.length <= 420 &&
        ((entry.isDirectory() && current.length < 8) || (entry.isFile() && isNote(entry.name))) ? relative : null;
      yield { path, directory: entry.isDirectory() };
      if (usable && entry.isDirectory() && current.length < 8) yield* entries(home, current);
    }
  }

  return {
    root: profileRoot,
    async list(id) {
      const notes = [];
      let visited = 0;
      for await (const { path, directory } of entries(await profileRoot(id))) {
        if (path && !directory) notes.push(path);
        if (++visited >= 2000 || notes.length >= 1000) break;
      }
      return notes;
    },
    async *files(id) {
      const home = await profileRoot(id, false).catch(error => {
        if (error instanceof Rejected && error.status === 404) return null;
        throw error;
      });
      if (home) for await (const { path, directory } of entries(home)) if (path && !directory) yield path;
    },
    exportNotes(id, collect) {
      return serialized(id, async () => {
        assertIdle(id);
        const home = await profileRoot(id);
        async function *notes() {
          for await (const { path, directory } of entries(home)) {
            if (path && !directory) yield { path, ...(await note(await locate(id, path))) };
          }
        }
        return collect(notes());
      });
    },
    async folders(id, limit = 2000) {
      const folders = [];
      let seen = 0;
      for await (const { path, directory } of entries(await profileRoot(id))) {
        if (path && directory) folders.push(path);
        if (++seen >= limit) break;
      }
      return folders;
    },
    mkdir(id, path) {
      const parts = parse(path);
      if (parts.length >= 8) throw new Rejected(400, 'Use up to seven folder levels.');
      return serialized(id, async () => {
        assertIdle(id);
        let home = await profileRoot(id);
        for (const part of parts) {
          home = join(home, part);
          await folder(home, true);
        }
        return { created: path };
      });
    },
    duplicate(id, input) { return snapshotAction(id, input, true); },
    trash(id, input) { return snapshotAction(id, input, false); },
    trashList(id) {
      store.profile(id);
      return store.all(`SELECT id,path,created FROM vault_file_actions WHERE profile=? AND state='trashed'
        ORDER BY created DESC,rowid DESC`, id);
    },
    restore(id, entry) {
      return serialized(id, async () => {
        store.profile(id);
        const row = store.one(`SELECT * FROM vault_file_actions WHERE profile=? AND id=?
          AND state IN ('trashed','restoring','restored')`, id, entry);
        if (!row) throw new Rejected(404, 'Trash entry not found.');
        if (row.state !== 'trashed') return finishFileAction(row);
        assertIdle(id);
        const file = await locate(id, row.path, true);
        if (await currentNote(file)) throw new Rejected(409, 'A vault note already exists at the original path.');
        store.transaction(() => {
          store.run("UPDATE vault_file_actions SET state='restoring' WHERE id=?", row.id);
          discardShare(id, row.path);
        });
        return finishFileAction({ ...row, state: 'restoring' });
      });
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
      return serialized(id, async () => {
        assertIdle(id);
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
    move(id, input, planMove) {
      const { path, dest, key } = input;
      const folderMove = input.kind === 'folder';
      const version = folderMove ? 'folder' : input.version;
      const sourceParts = parse(path), destinationParts = parse(dest);
      if (!folderMove && (!isNote(sourceParts.at(-1)) || !isNote(destinationParts.at(-1)))) {
        throw new Rejected(400, 'Choose Markdown note paths.');
      }
      if (folderMove && (sourceParts.length >= 8 || destinationParts.length >= 8)) {
        throw new Rejected(400, 'Use up to seven folder levels.');
      }
      const foldedPath = path.normalize('NFKC').toLowerCase();
      const foldedDest = dest.normalize('NFKC').toLowerCase();
      if (foldedPath === foldedDest || (folderMove && foldedDest.startsWith(foldedPath + '/'))) {
        throw new Rejected(400, 'Choose a destination outside the source path.');
      }
      if (typeof key !== 'string' || !/^[!-~]{1,128}$/.test(key) || (!folderMove && !/^[a-f0-9]{64}$/.test(version ?? ''))) {
        throw new Rejected(400, 'Supply a request key and the saved version for note moves.');
      }
      return serialized(id, async () => {
        store.profile(id);
        const prior = store.one('SELECT * FROM vault_moves WHERE profile=? AND request_key=?', id, key);
        if (prior) {
          if (prior.source !== path || prior.destination !== dest || prior.version !== version) {
            throw new Rejected(409, 'Request key already names a different vault move.');
          }
          return finishMove(id, prior);
        }
        assertIdle(id);
        let notes;
        if (folderMove) {
          const source = await locateParent(id, path);
          await folder(source);
          notes = await folderNotes(source, path, dest);
          const target = await locateParent(id, dest, true);
          if (await inspectPath(target)) throw new Rejected(409, 'A vault item already exists at the destination.');
          for (const child of notes) parse(dest + child.path.slice(path.length));
        } else {
          const current = await note(await locate(id, path));
          if (current.version !== version) throw new Rejected(409, 'Vault note changed. Reload before moving.');
          if (await currentNote(await locate(id, dest, true))) throw new Rejected(409, 'A vault note already exists at the destination.');
        }
        const plan = await planMove(path, dest, notes);
        if (!folderMove && plan.updates.find(edit => edit.source === path)?.version !== version) {
          throw new Rejected(409, 'Vault note changed during the link scan.');
        }
        if (folderMove) plan.notes = notes;
        const serializedPlan = JSON.stringify(plan);
        if (plan.updates.some(edit => Buffer.byteLength(edit.content) > noteLimit) ||
            Buffer.byteLength(serializedPlan) > 16 * 1024 * 1024) {
          throw new Rejected(413, 'The vault move rewrites too much material.');
        }
        const row = { id: randomUUID(), source: path, destination: dest, version, plan: serializedPlan, finished: null };
        store.transaction(() => {
          store.run('INSERT INTO vault_moves VALUES (?,?,?,?,?,?,?,NULL)', id, key, row.id, path, dest, version, row.plan);
          for (const child of notes ?? []) {
            discardShare(id, child.path);
            discardShare(id, dest + child.path.slice(path.length));
          }
          for (const edit of plan.updates) store.run('DELETE FROM vault_shares WHERE profile=? AND (path=? COLLATE NOCASE OR path=? COLLATE NOCASE)',
            id, edit.source, edit.dest);
        });
        return finishMove(id, row);
      });
    },
    pendingMoves(id) {
      store.profile(id);
      return store.all(`SELECT id,source,destination,version='folder' AS folder
        FROM vault_moves WHERE profile=? AND finished IS NULL`, id);
    },
    resumeMove(id, move) {
      return serialized(id, async () => {
        store.profile(id);
        const row = store.one('SELECT * FROM vault_moves WHERE profile=? AND id=?', id, move);
        if (!row) throw new Rejected(404, 'Vault move not found.');
        return finishMove(id, row);
      });
    },
    verifyBackupReady() {
      for (const profile of store.profiles()) assertIdle(profile.id);
    },
    async recoverChanges() {
      const pending = store.all('SELECT * FROM vault_moves WHERE finished IS NULL');
      for (const row of pending) {
        try { await serialized(row.profile, () => finishMove(row.profile, row)); }
        catch (error) {
          if (!(error instanceof Rejected)) throw error;
        }
      }
      const fileActions = store.all("SELECT * FROM vault_file_actions WHERE state IN ('copying','trashing','restoring')");
      for (const row of fileActions) {
        try { await serialized(row.profile, () => finishFileAction(row)); }
        catch (error) {
          if (!(error instanceof Rejected)) throw error;
        }
      }
    },
    write(id, path, input) {
      parse(path);
      if (typeof input.content !== 'string' || Buffer.byteLength(input.content) > noteLimit) {
        throw new Rejected(400, 'Supply a UTF-8 note of at most 1 MiB.');
      }
      if (input.version !== null && !/^[a-f0-9]{64}$/.test(input.version ?? '')) {
        throw new Rejected(400, 'Supply the current note version, or null to create one.');
      }
      return serialized(id, async () => {
        assertIdle(id);
        const file = await locate(id, path, input.version === null);
        const current = await currentNote(file);
        if ((current?.version ?? null) !== input.version) throw new Rejected(409, 'Vault note changed. Reload before saving.');
        const tmp = join(file.slice(0, -basename(file).length), '.edit-' + randomUUID());
        await saveBytes(file, input.content, tmp);
        const version = digest(input.content);
        store.run('DELETE FROM vault_shares WHERE profile=? AND path=? COLLATE NOCASE AND version<>?', id, path, version);
        return { version };
      });
    },
  };
}
