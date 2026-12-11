import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, link, stat, rename, open } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { gzipSync, gunzipSync, createGzip, createGunzip } from 'node:zlib';
import { Store } from './store.mjs';
import { lockInstance } from './instance-lock.mjs';
import { createVault } from './vault.mjs';

const format = 'tamanitomo-sqlite-v1';
const maxBytes = 64 * 1024 * 1024;
const hash = data => createHash('sha256').update(data).digest('hex');

async function boundedRead(path, limit) {
  if ((await stat(path)).size > limit) throw new Error('Recovery file exceeds the supported size.');
  const bytes = await readFile(path);
  if (bytes.length > limit) throw new Error('Recovery file exceeds the supported size.');
  return bytes;
}

async function staging(destination, action) {
  const target = resolve(destination);
  const directory = await mkdtemp(join(dirname(target), '.tamanitomo-recovery-'));
  try { return await action(directory, target); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

function inspect(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('Invalid SQLite integrity.');
    const present = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
    for (const t of ['profiles', 'conversations', 'operations', 'messages', 'events', 'facts', 'external_turns']) {
      if (!present.has(t)) throw new Error('Recovery file is missing required companion data.');
    }
    return present;
  } finally { db.close(); }
}

function snapshotDatabase(source, snapshot) {
  const original = new DatabaseSync(source, { readOnly: true });
  try { original.prepare('VACUUM INTO ?').run(snapshot); }
  finally { original.close(); }
  inspect(snapshot);
}

function pauseRestoredState(file) {
  const present = inspect(file);
  const store = new Store(file);
  try {
    store.recover();
    store.recoverExternalReplies();
    if (present.has('jobs')) store.run('UPDATE jobs SET paused=1');
    if (present.has('job_runs')) store.run("UPDATE job_runs SET state='interrupted',ended=?,detail=? WHERE state='running'",
      store.clock(), 'Restored from backup.');
    if (present.has('timeline_policy')) store.run('UPDATE timeline_policy SET enabled=0');
    if (present.has('photos')) store.run("UPDATE photos SET state='interrupted',finished=? WHERE state='generating'", store.clock());
    if (present.has('off_record')) store.run('UPDATE off_record SET ended=? WHERE ended IS NULL', store.clock());
    if (present.has('outreach_policy')) store.run('UPDATE outreach_policy SET enabled=0');
    if (present.has('outbox')) store.run("UPDATE outbox SET state='unknown',detail=? WHERE state='sending'", 'Restored from backup.');
    if (present.has('missions')) store.run("UPDATE missions SET state='pending',updated=?,detail=? WHERE state='claimed'",
      store.clock(), 'Restored from backup.');
    store.run("UPDATE external_turns SET reply_state='unknown' WHERE reply_state='pending'");
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { store.close(); }
}

export async function exportBackup(source, destination) {
  return staging(destination, async (directory, target) => {
    const snapshot = join(directory, 'snapshot.sqlite');
    snapshotDatabase(source, snapshot);
    const contents = await boundedRead(snapshot, maxBytes);
    const archive = gzipSync(JSON.stringify({ format, sha256: hash(contents), sqlite: contents.toString('base64') }));
    const stagingFile = join(directory, 'backup');
    await writeFile(stagingFile, archive, { mode: 0o600, flag: 'wx' });
    await link(stagingFile, target);
    return { format, sha256: hash(contents), bytes: archive.length };
  });
}

export async function restoreBackup(source, destination) {
  const compressed = await boundedRead(source, maxBytes);
  const envelope = JSON.parse(gunzipSync(compressed, { maxOutputLength: maxBytes * 1.4 }).toString());
  if (envelope?.format !== format || typeof envelope.sqlite !== 'string' || typeof envelope.sha256 !== 'string') {
    throw new Error('Unsupported companion recovery format.');
  }
  const bytes = Buffer.from(envelope.sqlite, 'base64');
  if (bytes.length > maxBytes || hash(bytes) !== envelope.sha256) throw new Error('Companion backup integrity check failed.');
  return staging(destination, async (directory, target) => {
    const file = join(directory, 'restored.sqlite');
    await writeFile(file, bytes, { mode: 0o600, flag: 'wx' });
    pauseRestoredState(file);
    await link(file, target);
    return { format, restored: target, automation: 'paused' };
  });
}

const workspaceFormat = 'tamanitomo-workspace-v1';
const chunkBytes = 65536;
const maxLine = 7 * 1024 * 1024;

export async function exportWorkspace(source, destination) {
  const home = resolve(source);
  const unlock = lockInstance(home);
  try {
    return await staging(destination, async (stage, target) => {
      const database = join(stage, 'snapshot.sqlite');
      snapshotDatabase(join(home, 'companion.sqlite'), database);
      const store = new Store(database);
      const vault = createVault(home, store);
      try { vault.verifyBackupReady(); }
      catch (error) { store.close(); throw error; }
      const digest = createHash('sha256');
      let notes = 0;
      let sha256;
      function line(row) {
        const value = JSON.stringify(row) + '\n';
        digest.update(value);
        return value;
      }
      async function *records() {
        yield line({ kind: 'header', format: workspaceFormat });
        for await (const chunk of createReadStream(database, { highWaterMark: chunkBytes })) {
          yield line({ kind: 'sqlite', data: chunk.toString('base64') });
        }
        for (const profile of store.profiles()) {
          for (const path of await vault.folders(profile.id, Infinity)) {
            yield line({ kind: 'folder', profile: profile.id, path });
          }
          for await (const path of vault.files(profile.id)) {
            const { content, version } = await vault.read(profile.id, path);
            yield line({ kind: 'note', profile: profile.id, path, content, version });
            notes++;
          }
        }
        sha256 = digest.digest('hex');
        yield JSON.stringify({ kind: 'end', sha256, notes }) + '\n';
      }
      const archive = join(stage, 'workspace-backup');
      try { await pipeline(records(), createGzip(), createWriteStream(archive, { flags: 'wx', mode: 0o600 })); }
      finally { store.close(); }
      await link(archive, target);
      return { format: workspaceFormat, bytes: (await stat(target)).size, sha256, notes };
    });
  } finally { unlock(); }
}

async function *archiveLines(source) {
  const input = createReadStream(source);
  const uncompressed = createGunzip();
  const reading = pipeline(input, uncompressed);
  void reading.catch(() => {});
  try {
    let chunks = [];
    let size = 0;
    for await (const chunk of uncompressed) {
      let start = 0;
      while (start < chunk.length) {
        const split = chunk.indexOf(10, start);
        const part = chunk.subarray(start, split < 0 ? chunk.length : split + 1);
        size += part.length;
        if (size > maxLine) throw new Error('Workspace archive record is too large.');
        chunks.push(part);
        if (split < 0) break;
        yield Buffer.concat(chunks, size);
        chunks = [];
        size = 0;
        start = split + 1;
      }
    }
    await reading;
    if (size > 0) throw new Error('Workspace archive ended before a complete record.');
  } finally {
    input.destroy();
    uncompressed.destroy();
    await reading.catch(() => {});
  }
}

export async function restoreWorkspace(source, parent) {
  const base = resolve(parent);
  const stage = await mkdtemp(join(base, '.tamanitomo-restoring-'));
  const target = join(base, 'tamanitomo-restored-' + randomUUID());
  try {
    const database = join(stage, 'companion.sqlite');
    const digest = createHash('sha256');
    let noteCount = 0;
    let header = false;
    let footer = false;
    let vault;
    let store;
    let file = await open(database, 'wx', 0o600);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    try {
      for await (const line of archiveLines(source)) {
        const row = JSON.parse(decoder.decode(line));
        if (footer) throw new Error('Workspace archive contains data after its integrity record.');
        if (!header) {
          if (row?.kind !== 'header' || row.format !== workspaceFormat) throw new Error('Unsupported workspace archive.');
          header = true;
        } else if (row?.kind === 'sqlite' && file) {
          if (typeof row.data !== 'string' || row.data.length > Math.ceil(chunkBytes / 3) * 4 ||
              !/^[A-Za-z0-9+/]+={0,2}$/.test(row.data)) throw new Error('Invalid SQLite archive chunk.');
          await file.writeFile(Buffer.from(row.data, 'base64'));
        } else if (row?.kind === 'note' || row?.kind === 'folder' || row?.kind === 'end') {
          if (file) {
            await file.close();
            file = undefined;
            inspect(database);
          }
          if (row.kind === 'end') {
            if (row.sha256 !== digest.digest('hex') || row.notes !== noteCount) throw new Error('Workspace archive integrity check failed.');
            footer = true;
            continue;
          }
          if (!vault) {
            store = new Store(database);
            vault = createVault(stage, store, { restoring: true });
          }
          if (row.kind === 'folder') await vault.mkdir(row.profile, row.path);
          else {
            if (typeof row.content !== 'string' || row.version !== hash(row.content)) throw new Error('Vault note integrity check failed.');
            await vault.write(row.profile, row.path, { version: null, content: row.content });
            noteCount++;
          }
        } else throw new Error('Unexpected workspace archive record.');
        digest.update(line);
      }
    } finally { await file?.close(); store?.close(); }
    if (!footer) throw new Error('Workspace archive is missing its integrity record.');
    pauseRestoredState(database);
    await rename(stage, target);
    return { format: workspaceFormat, restored: target, automation: 'paused', notes: noteCount };
  } finally { await rm(stage, { recursive: true, force: true }); }
}
