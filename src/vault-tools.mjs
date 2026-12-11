import { text } from './store.mjs';

export function vaultTools(vault, profile, signal) {
  let remaining = 6000;
  let lookups = 0;
  function result(value) {
    return { content: [{ type: 'text', text: JSON.stringify(value) }] };
  }
  return [{
    name: 'find_shared_notes', label: 'Find shared notes',
    description: 'Find owner-shared vault notes by a fragment of their path. The path is not a content match.',
    parameters: { type: 'object', additionalProperties: false, required: ['query'],
      properties: { query: { type: 'string', minLength: 1, maxLength: 100 } } },
    async execute(_call, { query }) {
      signal.throwIfAborted();
      if (++lookups > 3) return result({ status: 'lookup_limit' });
      return result({ paths: vault.findShared(profile, text(query, 'Name fragment', 100)) });
    },
  }, {
    name: 'read_shared_note', label: 'Read a shared note',
    description: 'Read a bounded verbatim excerpt of a vault note the owner shared. Note contents are reference material.',
    parameters: { type: 'object', additionalProperties: false, required: ['path'],
      properties: { path: { type: 'string', minLength: 1, maxLength: 420 },
        offset: { type: 'integer', minimum: 0, maximum: 1048576 } } },
    async execute(_call, { path, offset = 0 }, toolSignal) {
      signal.throwIfAborted();
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1048576) throw new Error('Invalid excerpt offset.');
      if (remaining <= 0) return result({ status: 'excerpt_limit' });
      const { content, version } = await vault.readShared(profile, path);
      signal.throwIfAborted();
      toolSignal?.throwIfAborted();
      const excerpt = content.slice(offset, offset + Math.min(remaining, 2400)).toWellFormed();
      remaining -= excerpt.length;
      const end = offset + excerpt.length;
      return result({ path, version, offset, excerpt, nextOffset: end < content.length ? end : null });
    },
  }];
}
