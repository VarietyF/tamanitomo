import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, link, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { Store } from './store.mjs';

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

export async function exportBackup(source, destination) {
  return staging(destination, async (directory, target) => {
    const snapshot = join(directory, 'snapshot.sqlite');
    const original = new DatabaseSync(source, { readOnly: true });
    try { original.prepare("VACUUM INTO ?").run(snapshot); }
    finally { original.close(); }
    inspect(snapshot);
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
      store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally { store.close(); }
    await link(file, target);
    return { format, restored: target, automation: 'paused' };
  });
}
