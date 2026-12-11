import { crc32, deflateRaw } from 'node:zlib';
import { promisify } from 'node:util';
import { Rejected } from './store.mjs';

const compress = promisify(deflateRaw);
const archiveLimit = 64 * 1024 * 1024;
const maximumEntries = 2000;
const utf8 = 0x0800;
const compression = 8;
const version = 20;
const dosDate = 33; // 1980-01-01

export async function zipVault(notes, signal) {
  const local = [];
  const directory = [];
  let offset = 0;
  let bytes = 0;
  for await (const { path, content } of notes) {
    signal?.throwIfAborted();
    const label = Buffer.from(path);
    const original = Buffer.from(content);
    bytes += original.length;
    if (bytes > archiveLimit || directory.length >= maximumEntries * 2) {
      throw new Rejected(413, 'The vault exceeds the archive export limit.');
    }
    const data = await compress(original);
    const digest = crc32(original);
    const entry = Buffer.alloc(30);
    entry.writeUInt32LE(0x04034b50, 0);
    entry.writeUInt16LE(version, 4);
    entry.writeUInt16LE(utf8, 6);
    entry.writeUInt16LE(compression, 8);
    entry.writeUInt16LE(dosDate, 12);
    entry.writeUInt32LE(digest, 14);
    entry.writeUInt32LE(data.length, 18);
    entry.writeUInt32LE(original.length, 22);
    entry.writeUInt16LE(label.length, 26);
    local.push(entry, label, data);

    const index = Buffer.alloc(46);
    index.writeUInt32LE(0x02014b50, 0);
    index.writeUInt16LE(version, 4);
    index.writeUInt16LE(version, 6);
    entry.copy(index, 8, 6, 28);
    index.writeUInt32LE(offset, 42);
    directory.push(index, label);
    offset += entry.length + label.length + data.length;
  }

  const footer = Buffer.alloc(22);
  const count = directory.length / 2;
  footer.writeUInt32LE(0x06054b50, 0);
  footer.writeUInt16LE(count, 8);
  footer.writeUInt16LE(count, 10);
  footer.writeUInt32LE(directory.reduce((total, entry) => total + entry.length, 0), 12);
  footer.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...directory, footer]);
}
