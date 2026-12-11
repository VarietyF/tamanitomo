import { words } from './context.mjs';

export function installTranscriptIndex(store) {
  store.transaction(() => {
    const existed = store.one("SELECT 1 FROM sqlite_schema WHERE name='owner_transcript'");
    store.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS owner_transcript USING fts5(
        content, content='messages', content_rowid='seq', tokenize='unicode61 remove_diacritics 2'
      );
      CREATE TRIGGER IF NOT EXISTS index_owner_message AFTER INSERT ON messages WHEN new.speaker='owner' BEGIN
        INSERT INTO owner_transcript(rowid,content) VALUES (new.seq,new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS unindex_owner_message AFTER DELETE ON messages WHEN old.speaker='owner' BEGIN
        INSERT INTO owner_transcript(owner_transcript,rowid,content) VALUES ('delete',old.seq,old.content);
      END;
    `);
    if (!existed) store.run("INSERT INTO owner_transcript(rowid,content) SELECT seq,content FROM messages WHERE speaker='owner'");
  });
}

function snippet(content, tokens) {
  const match = new RegExp(tokens.toSorted((a, b) => b.length - a.length).map(RegExp.escape).join('|'), 'iu').exec(content);
  let start = Math.max(0, (match?.index ?? 0) - 70);
  let end = Math.min(content.length, start + 320);
  if (/[\uDC00-\uDFFF]/u.test(content[start])) start--;
  if (/[\uDC00-\uDFFF]/u.test(content[end])) end--;
  return content.slice(start, end);
}

export function recallTranscript(store, profile, query, excludeOperation) {
  const tokens = [...words(query)].slice(0, 8);
  if (!tokens.length) return [];
  const terms = tokens.map(word => '"' + word + '"');
  const tiers = [['all', terms.join(' AND ')]];
  if (terms.length > 2) {
    const pairs = terms.flatMap((first, index) => terms.slice(index + 1).map(second => '(' + first + ' AND ' + second + ')'));
    tiers.push(['multiple', pairs.join(' OR ')]);
  }
  if (terms.length > 1) tiers.push(['any', terms.join(' OR ')]);
  const results = new Map();
  for (const [tier, expression] of tiers) {
    const rows = store.all(`SELECT m.id,m.conversation,m.content,m.created FROM owner_transcript
      JOIN messages m ON m.seq=owner_transcript.rowid JOIN conversations c ON c.id=m.conversation
      WHERE owner_transcript MATCH ? AND c.profile=? AND m.speaker='owner'
      AND (? IS NULL OR m.operation<>?) ORDER BY m.seq DESC LIMIT 8`,
    expression, profile, excludeOperation, excludeOperation);
    for (const row of rows) {
      if (!results.has(row.id)) {
        results.set(row.id, { id: row.id, conversation: row.conversation, quote: snippet(row.content, tokens),
          created: row.created, tier });
      }
      if (results.size >= 8) return [...results.values()];
    }
  }
  return [...results.values()];
}
