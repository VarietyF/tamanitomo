import { Rejected, text } from './store.mjs';

export async function pinNotes(vault, profile, paths) {
  if (!Array.isArray(paths) || paths.length > 3) throw new Rejected(400, 'Choose up to three notes.');
  const selected = [...new Set(paths.map(path => text(path, 'Note path', 420)))];
  return Promise.all(selected.map(async path => ({ path, version: (await vault.read(profile, path)).version })));
}

export function evidenceReader(vault, profile, notes, ownerKey) {
  const receipts = new Map();
  let attempts = 0;
  return {
    receipts,
    async read(id, phrase) {
      if (++attempts > 3) return { status: 'read_limit' };
      const target = notes.find(note => note.id === id);
      if (!target) throw new Rejected(404, 'Selected note not found.');
      const wanted = phrase ? text(phrase, 'Exact phrase', 100) : '';
      const current = await vault.read(profile, target.path).catch(error => {
        if (error instanceof Rejected && error.status === 404) return null;
        throw error;
      });
      if (!current || current.version !== target.version) return { status: current ? 'changed' : 'missing', id };
      const at = wanted ? current.content.indexOf(wanted) : 0;
      if (at < 0 || !current.content.trim()) return { status: 'no_excerpt', id };
      const start = Math.max(0, at - 300);
      const excerpt = current.content.slice(start, start + 1200).toWellFormed();
      const receipt = { [ownerKey]: target[ownerKey], path: target.path, version: target.version };
      receipts.set(id, receipt);
      return { status: 'read', id, ...receipt, excerpt };
    },
  };
}
