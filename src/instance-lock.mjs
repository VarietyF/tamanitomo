import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

export function lockInstance(directory) {
  // A separate database keeps this lifetime write lock independent from the companion store.
  // SQLite releases it on process exit, including an unclean stop.
  const gate = new DatabaseSync(join(directory, 'instance-lock.sqlite'));
  try {
    gate.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE;');
  } catch (error) {
    gate.close();
    if (error.errcode === 5 || error.errcode === 6) throw new Error('Another service holds this companion data directory.');
    throw error;
  }
  return () => gate.close();
}
