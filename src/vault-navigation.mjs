import { posix } from 'node:path';
import { parse } from 'yaml';
import { Rejected, text } from './store.mjs';

const scanLimit = 2000;
const folded = value => value.normalize('NFKC').toLowerCase();
const stem = path => posix.basename(path, posix.extname(path));

function metadata(content) {
  const match = /^---\r?\n([\s\S]{1,16000}?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!match) return { aliases: [], body: content };
  let aliases = [];
  try {
    const value = parse(match[1], { maxAliasCount: 0 })?.aliases;
    aliases = (Array.isArray(value) ? value : [value]).filter(item => typeof item === 'string')
      .map(item => item.trim()).filter(item => item.length > 0 && item.length <= 160).slice(0, 30);
  } catch {
    // Malformed front matter does not prevent indexing the rest of the note.
  }
  return { aliases, body: content.slice(match[0].length) };
}

function noteIndex(content) {
  const { aliases, body } = metadata(content);
  const links = [];
  const visible = [];
  let fence = '';
  let limited = false;
  function record(link) {
    if (links.length < 200) links.push(link);
    else limited = true;
  }
  let offset = content.length - body.length;
  for (const raw of body.match(/[^\n]*\n|[^\n]+$/gu) ?? []) {
    const start = offset;
    offset += raw.length;
    const line = raw.replace(/\r?\n$/u, '');
    const edge = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (edge && edge[1][0] === fence[0] && edge[1].length >= fence.length && !edge[2].trim()) fence = '';
      continue;
    }
    if (edge) { fence = edge[1]; continue; }
    const clean = line.replace(/(`+)[^`]*?\1/gu, part => ' '.repeat(part.length));
    for (const match of clean.matchAll(/(!?)\[\[([^\]\n]+)\]\]/gu)) {
      if (clean[match.index - 1] === '\\') continue;
      const [address, label] = match[2].split('|', 2);
      const [name, heading] = address.split('#', 2);
      const target = name.trim();
      record({ kind: 'wiki', target, heading, label: label?.trim(), embed: Boolean(match[1]),
        at: start + match.index + match[1].length + 2 + name.indexOf(target) });
    }
    for (const match of clean.matchAll(/(!?)\[([^\]\n]*)\]\(\s*(?:<([^>\n]+)>|([^\s)\n]+))(?:\s+"[^"\n]*")?\s*\)/dgu)) {
      if (clean[match.index - 1] === '\\') continue;
      const [target, heading] = (match[3] ?? match[4]).split('#', 2);
      record({ kind: 'md', target, heading, label: match[2], embed: Boolean(match[1]),
        at: start + (match.indices[3] ?? match.indices[4])[0] });
    }
    visible.push(clean.replace(/!?\[\[[^\]\n]+\]\]/gu, '').replace(/!?\[[^\]\n]*\]\([^\n)]*\)/gu, ''));
  }
  const title = visible.find(line => /^#\s+\S/.test(line))?.replace(/^#\s+/, '').trim();
  const plain = visible.join('\n');
  return { aliases, title, links, plain: plain.slice(0, 20000), linkLimit: limited, limited: limited || plain.length > 20000 };
}

function lookup(index) {
  const byPath = new Map(), byName = new Map();
  function add(map, name, path) {
    const key = folded(name);
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(path);
  }
  for (const [path, entry] of index) {
    add(byPath, path, path);
    for (const alias of [posix.basename(path), stem(path), ...entry.aliases]) add(byName, alias, path);
  }
  return { byPath, byName };
}

function resolveLink(kind, target, source, paths) {
  if (!target || target.startsWith('//') || /^[a-z][a-z0-9+.-]*:/iu.test(target)) return [];
  let candidates;
  if (kind === 'wiki') {
    candidates = !target.includes('/') ? paths.byName.get(folded(target)) :
      paths.byPath.get(folded(target.replace(/^\//, '') + (target.toLowerCase().endsWith('.md') ? '' : '.md')));
  } else {
    let href;
    try { href = decodeURIComponent(target); } catch { return []; }
    const absolute = href.startsWith('/') ? href.slice(1) : posix.join(posix.dirname(source), href);
    const normalized = posix.normalize(absolute);
    if (normalized.startsWith('../') || normalized.includes('\\')) return [];
    candidates = paths.byPath.get(folded(normalized));
  }
  return [...(candidates ?? [])];
}

function relocateLinks(content, links, source, destination, before, after, moved) {
  const edits = [];
  let ambiguous = 0;
  for (const link of links) {
    const candidates = resolveLink(link.kind, link.target, source, before);
    if (candidates.length > 1 && candidates.some(path => moved.has(path))) ambiguous++;
    if (candidates.length !== 1) continue;
    const target = moved.get(candidates[0]) ?? candidates[0];
    const current = resolveLink(link.kind, link.target, destination, after);
    if (current.length === 1 && current[0] === target) continue;
    const replacement = link.kind === 'wiki'
      ? (target.includes('/') ? target.slice(0, -3) : '/' + target.slice(0, -3))
      : (link.target.startsWith('/') ? '/' + target : posix.relative(posix.dirname(destination), target))
        .split('/').map(encodeURIComponent).join('/');
    edits.push({ at: link.at, size: link.target.length, replacement });
  }
  for (const edit of edits.toSorted((a, b) => b.at - a.at)) {
    content = content.slice(0, edit.at) + edit.replacement + content.slice(edit.at + edit.size);
  }
  return { content, rewritten: edits.length, ambiguous };
}

export function createVaultNavigation(vault) {
  const inFlight = new Map();
  async function *scan(profile, report) {
    for await (const path of vault.files(profile)) {
      if (report.scanned >= scanLimit) { report.limited = true; break; }
      report.scanned++;
      try { const { content, version } = await vault.read(profile, path); yield [path, content, version]; }
      catch (error) {
        if (error instanceof Rejected || ['EACCES', 'ENOENT'].includes(error.code)) { report.limited = true; report.incomplete = true; }
        else throw error;
      }
    }
  }
  async function snapshot(profile) {
    if (!inFlight.has(profile)) {
      const running = (async () => {
        const index = new Map();
        const report = { scanned: 0, limited: false };
        for await (const [path, content, version] of scan(profile, report)) {
          const note = { ...noteIndex(content), version };
          index.set(path, note);
          if (note.limited) report.limited = true;
        }
        return { index, paths: lookup(index), ...report };
      })().finally(() => inFlight.delete(profile));
      inFlight.set(profile, running);
    }
    return inFlight.get(profile);
  }
  return {
    move(profile, input) {
      return vault.move(profile, input, async (from, to, notes) => {
        const { index, paths, scanned, incomplete } = await snapshot(profile);
        const affected = notes ?? [{ path: from, version: index.get(from)?.version }];
        if (incomplete || scanned >= scanLimit || [...index.values()].some(note => note.linkLimit) ||
            affected.some(item => !index.has(item.path) || index.get(item.path).version !== item.version)) {
          throw new Rejected(409, 'The vault link scan could not cover this move.');
        }
        const moved = new Map(affected.map(item => [item.path, to + item.path.slice(from.length)]));
        const updated = new Map(index);
        for (const [source, dest] of moved) {
          const target = paths.byPath.get(folded(dest));
          if (target?.size) throw new Rejected(409, 'A vault note already uses this destination name.');
          updated.delete(source);
          updated.set(dest, index.get(source));
        }
        const after = lookup(updated);
        const plan = { updates: [], rewritten: 0, ambiguous: 0 };
        for (const [source, entry] of index) {
          const loaded = await vault.read(profile, source);
          const fresh = noteIndex(loaded.content);
          if (loaded.version !== entry.version) {
            throw new Rejected(409, 'A vault note changed during the link scan. Retry the move.');
          }
          const dest = moved.get(source) ?? source;
          const changed = relocateLinks(loaded.content, fresh.links, source, dest, paths, after, moved);
          plan.rewritten += changed.rewritten;
          plan.ambiguous += changed.ambiguous;
          if (changed.rewritten || (!notes && source === from)) {
            plan.updates.push({ source, dest, version: loaded.version, content: changed.content });
          }
        }
        return plan;
      });
    },
    async search(profile, input) {
      const query = text(input, 'Search query', 200);
      if (query.length < 2) throw new Rejected(400, 'Search for at least two characters.');
      const matcher = new RegExp(RegExp.escape(query), 'iu');
      const report = { scanned: 0, limited: false };
      const matches = [];
      for await (const [path, content] of scan(profile, report)) {
        const match = matcher.exec(content);
        if (!match && !matcher.test(path)) continue;
        const at = match?.index ?? 0;
        matches.push({ path, excerpt: content.slice(Math.max(0, at - 80), at + 200).toWellFormed() });
        if (matches.length >= 50) { report.limited = true; break; }
      }
      return { matches, ...report };
    },
    async resolve(profile, { source, target, kind }) {
      await vault.read(profile, source);
      if (!['wiki', 'md'].includes(kind)) throw new Rejected(400, 'Choose wiki or Markdown link syntax.');
      const address = text(target, 'Link target', 520).split(/[|#]/, 1)[0].trim();
      const { paths, limited } = await snapshot(profile);
      return { candidates: resolveLink(kind, address, source, paths), limited };
    },
    async backlinks(profile, path) {
      await vault.read(profile, path);
      const { index, paths, limited } = await snapshot(profile);
      const entry = index.get(path);
      if (!entry) return { linked: [], ambiguous: [], unlinked: [], limited: true };
      const linked = [], ambiguous = [], unlinked = [];
      const names = [entry.title, stem(path), ...entry.aliases].filter(value => value && value.length < 160);
      const mention = new RegExp('(?<![\\p{L}\\p{N}])(?:' + names.map(RegExp.escape).join('|') + ')(?![\\p{L}\\p{N}])', 'iu');
      for (const [source, note] of index) {
        if (source === path) continue;
        let found = false;
        for (const link of note.links) {
          const candidates = resolveLink(link.kind, link.target, source, paths);
          if (!candidates.includes(path)) continue;
          const item = { path: source, label: link.label || link.target, embed: link.embed, heading: link.heading ?? null };
          if (candidates.length === 1) { linked.push(item); found = true; }
          else ambiguous.push({ ...item, candidates });
        }
        const match = !found && unlinked.length < 50 && mention.exec(note.plain);
        if (match) unlinked.push({ path: source, excerpt: note.plain.slice(Math.max(0, match.index - 70), match.index + 160).toWellFormed() });
      }
      return { linked: linked.slice(0, 100), ambiguous: ambiguous.slice(0, 100), unlinked,
        limited: limited || linked.length > 100 || ambiguous.length > 100 || unlinked.length >= 50 };
    },
  };
}
