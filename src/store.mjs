import { Attachments, attachmentIds } from './attachments.mjs';
import { installTranscriptIndex, recallTranscript } from './transcript-search.mjs';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';

export class Rejected extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function text(value, field, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new Rejected(400, `${field} must contain 1–${limit} characters.`);
  }
  return value.trim();
}

export class Store {
  constructor(path, clock = () => Date.now()) {
    this.db = new DatabaseSync(path);
    this.clock = clock;
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS profiles (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, owner TEXT NOT NULL, persona TEXT NOT NULL, created INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), channel TEXT NOT NULL,
        place TEXT NOT NULL, created INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS operations (
        id TEXT PRIMARY KEY, conversation TEXT NOT NULL REFERENCES conversations(id), client_key TEXT NOT NULL,
        input TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('queued','running','completed','cancelled','failed','interrupted')),
        created INTEGER NOT NULL, ended INTEGER, error TEXT,
        UNIQUE(conversation, client_key)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_turn ON operations(conversation) WHERE state IN ('queued','running');
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, conversation TEXT NOT NULL REFERENCES conversations(id),
        operation TEXT NOT NULL REFERENCES operations(id), speaker TEXT NOT NULL CHECK(speaker IN ('owner','companion')),
        content TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE(operation, speaker)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation, seq);
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY, operation TEXT NOT NULL REFERENCES operations(id), kind TEXT NOT NULL, data TEXT NOT NULL, at INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS events_operation ON events(operation, seq);
      CREATE TABLE IF NOT EXISTS commitments (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), summary TEXT NOT NULL,
        evidence TEXT NOT NULL REFERENCES messages(id), created INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS commitments_profile ON commitments(profile, created);
      CREATE INDEX IF NOT EXISTS commitments_evidence ON commitments(evidence);
      CREATE TABLE IF NOT EXISTS external_turns (
        profile TEXT NOT NULL REFERENCES profiles(id), channel TEXT NOT NULL,
        external_id TEXT NOT NULL, operation TEXT NOT NULL UNIQUE REFERENCES operations(id),
        reply_state TEXT NOT NULL CHECK(reply_state IN ('pending','sending','sent','failed','unknown')),
        PRIMARY KEY(profile,channel,external_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS compatibility_sessions (
        profile TEXT NOT NULL REFERENCES profiles(id), client_key TEXT NOT NULL,
        conversation TEXT NOT NULL UNIQUE REFERENCES conversations(id),
        PRIMARY KEY(profile,client_key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS compatibility_runs (
        operation TEXT PRIMARY KEY REFERENCES operations(id),
        profile TEXT NOT NULL REFERENCES profiles(id), client_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
        UNIQUE(profile,client_key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS run_steering (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
        operation TEXT NOT NULL REFERENCES compatibility_runs(operation),
        client_key TEXT NOT NULL, content TEXT NOT NULL, created INTEGER NOT NULL, applied INTEGER,
        UNIQUE(operation,client_key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS facts (
        seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, profile TEXT NOT NULL REFERENCES profiles(id),
        statement TEXT NOT NULL, quote TEXT NOT NULL, evidence TEXT NOT NULL REFERENCES messages(id),
        supersedes TEXT REFERENCES facts(id), created INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS facts_profile ON facts(profile, seq);
      CREATE UNIQUE INDEX IF NOT EXISTS facts_successor ON facts(supersedes) WHERE supersedes IS NOT NULL;
      CREATE TABLE IF NOT EXISTS forgotten_facts (
        id TEXT PRIMARY KEY REFERENCES facts(id), created INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS receipts (
        operation TEXT NOT NULL REFERENCES operations(id), call TEXT NOT NULL, args TEXT NOT NULL, result TEXT NOT NULL,
        PRIMARY KEY(operation, call)
      ) STRICT;
    `);
    if (!this.db.prepare('PRAGMA table_info(conversations)').all().some(column => column.name === 'closed')) {
      this.db.exec('ALTER TABLE conversations ADD COLUMN closed INTEGER');
    }
    if (!this.db.prepare('PRAGMA table_info(events)').all().some(column => column.name === 'at')) {
      this.db.exec('ALTER TABLE events ADD COLUMN at INTEGER');
    }
    installTranscriptIndex(this);
    this.attachments = new Attachments(this);
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  close() {
    this.db.close();
  }
  one(query, ...values) {
    return this.db.prepare(query).get(...values);
  }
  all(query, ...values) {
    return this.db.prepare(query).all(...values);
  }
  run(query, ...values) {
    return this.db.prepare(query).run(...values);
  }
  profiles() {
    return this.all('SELECT id,name,owner,created FROM profiles ORDER BY created,id');
  }
  addProfile(input) {
    const row = {
      id: randomUUID(), name: text(input.name, 'Companion name', 80), owner: text(input.owner, 'Your name', 80),
      persona: text(input.persona, 'Persona', 3000), created: this.clock(),
    };
    this.run('INSERT INTO profiles VALUES (?,?,?,?,?)', row.id, row.name, row.owner, row.persona, row.created);
    return row;
  }
  profile(id) {
    const row = this.one('SELECT * FROM profiles WHERE id=?', id);
    if (!row) throw new Rejected(404, 'Profile not found.');
    return row;
  }
  conversations(profile) {
    this.profile(profile);
    return this.all('SELECT id,place,channel,created,closed FROM conversations WHERE profile=? ORDER BY created DESC,id', profile);
  }
  addConversation(profile, input, channel = 'workspace') {
    this.profile(profile);
    const row = { id: randomUUID(), profile, channel,
      place: input.place ? text(input.place, 'Conversation name', 60) : 'Chat', created: this.clock() };
    this.run('INSERT INTO conversations(id,profile,channel,place,created) VALUES (?,?,?,?,?)', row.id, row.profile, row.channel, row.place, row.created);
    return row;
  }
  conversation(profile, id) {
    const row = this.one('SELECT * FROM conversations WHERE id=? AND profile=?', id, profile);
    if (!row) throw new Rejected(404, 'Conversation not found.');
    return row;
  }
  operation(profile, id) {
    const row = this.one(`SELECT o.id,o.conversation,o.state,o.created,o.ended,o.error
      FROM operations o JOIN conversations c ON o.conversation=c.id WHERE o.id=? AND c.profile=?`, id, profile);
    if (!row) throw new Rejected(404, 'Operation not found.');
    return row;
  }
  accept(profile, conversation, input, checkImages) {
    return this.transaction(() => this.acceptLocked(profile, conversation, input, checkImages));
  }
  acceptLocked(profile, conversation, input, checkImages) {
    const thread = this.conversation(profile, conversation);
    const key = text(input.key, 'Request key', 128);
    const images = attachmentIds(input.attachments);
    const body = images.length && input.text === '' ? '' : text(input.text, 'Message', 12000);
    const old = this.one('SELECT id,input FROM operations WHERE conversation=? AND client_key=?', conversation, key);
    if (old) {
      if (old.input !== body || JSON.stringify(images) !== JSON.stringify(this.attachments.linked(old.id).map(row => row.id))) {
        throw new Rejected(409, 'Request key already names a different message.');
      }
      return { operation: this.operation(profile, old.id), created: false };
    }
    if (thread.closed !== null) throw new Rejected(409, 'Start a new conversation. This one was closed.');
    if (this.one("SELECT 1 FROM operations WHERE conversation=? AND state IN ('queued','running')", conversation)) {
      throw new Rejected(409, 'This conversation already has a running turn.');
    }
    if (images.length) {
      checkImages?.(profile);
      this.attachments.select(profile, images);
    }
    const id = randomUUID();
    const now = this.clock();
    this.run("INSERT INTO operations VALUES (?,?,?,?,'queued',?,NULL,NULL)", id, conversation, key, body, now);
    this.attachments.link(id, images);
    this.addMessage(conversation, id, 'owner', body, now);
    this.appendEvent(id, 'queued', {});
    return { operation: this.operation(profile, id), created: true };
  }
  externalTurn(profile, channel, externalId) {
    const row = this.one('SELECT operation FROM external_turns WHERE profile=? AND channel=? AND external_id=?',
      profile, channel, externalId);
    if (row) return { operation: this.operation(profile, row.operation), created: false };
  }
  acceptExternal(profile, { channel, place, externalId, content, attachments }, checkImages) {
    return this.transaction(() => {
      this.profile(profile);
      const old = this.externalTurn(profile, channel, externalId);
      if (old) return old;
      let thread = this.one(`SELECT id FROM conversations WHERE profile=? AND channel=? AND place=?
        AND closed IS NULL ORDER BY created DESC,rowid DESC LIMIT 1`, profile, channel, place);
      if (!thread) {
        thread = { id: randomUUID() };
        this.run('INSERT INTO conversations(id,profile,channel,place,created) VALUES (?,?,?,?,?)',
          thread.id, profile, channel, place, this.clock());
      }
      const accepted = this.acceptLocked(profile, thread.id, { key: channel + ':' + externalId, text: content, attachments }, checkImages);
      this.run("INSERT INTO external_turns VALUES (?,?,?,?,'pending')", profile, channel, externalId, accepted.operation.id);
      return accepted;
    });
  }
  externalReplies(channel) {
    return this.all(`SELECT e.operation FROM external_turns e JOIN operations o ON o.id=e.operation
      WHERE e.channel=? AND e.reply_state='pending' AND o.state='completed' ORDER BY o.ended,o.id`, channel);
  }
  claimExternalReply(id, channel) {
    return this.transaction(() => {
      const row = this.one(`SELECT e.profile,m.content AS text FROM external_turns e
        JOIN messages m ON m.operation=e.operation AND m.speaker='companion'
        WHERE e.operation=? AND e.channel=? AND e.reply_state='pending'`, id, channel);
      if (!row) return;
      this.run("UPDATE external_turns SET reply_state='sending' WHERE operation=?", id);
      return row;
    });
  }
  finishExternalReply(id, state) {
    this.run("UPDATE external_turns SET reply_state=? WHERE operation=? AND reply_state='sending'", state, id);
  }
  recoverExternalReplies() {
    this.run("UPDATE external_turns SET reply_state='unknown' WHERE reply_state='sending'");
  }
  handoff(id) {
    const { conversation, profile } = this.turnInput(id);
    return this.all(`SELECT m.speaker,m.content,m.created,c.place FROM messages m
       JOIN conversations c ON m.conversation=c.id
       JOIN operations o ON o.id=m.operation
       WHERE c.profile=? AND c.id<>? AND m.created>=? AND o.state='completed'
       ORDER BY m.seq DESC LIMIT 12`, profile, conversation, this.clock() - 36 * 3600000).reverse();
  }
  messages(profile, conversation, limit = 100) {
    this.conversation(profile, conversation);
    const rows = this.all(`SELECT m.id,m.speaker,m.content,m.created,m.operation,
      CASE WHEN m.speaker='owner' THEN (
        SELECT json_group_array(json_object('content',content,'applied',applied) ORDER BY seq)
        FROM run_steering WHERE operation=m.operation
      ) END AS steering
      FROM messages m WHERE m.conversation=? ORDER BY m.seq DESC LIMIT ?`, conversation, limit);
    const attached = this.all(`SELECT o.operation,a.id,a.name,a.type FROM operation_attachments o
      JOIN chat_attachments a ON a.id=o.attachment WHERE o.operation IN (
        SELECT operation FROM messages WHERE conversation=? ORDER BY seq DESC LIMIT ?)
      ORDER BY o.position`, conversation, limit);
    return rows.reverse().map(({ operation, steering, ...row }) => {
      if (row.speaker !== 'owner') return row;
      const attachments = attached.filter(item => item.operation === operation).map(({ operation: _, ...item }) => item);
      const guidance = steering ? JSON.parse(steering) : [];
      return { ...row, ...(attachments.length ? { attachments } : {}), ...(guidance.length ? { guidance } : {}) };
    });
  }
  turnInput(id) {
    return this.one(`SELECT o.input,o.conversation,c.profile,m.id AS evidence
          FROM operations o JOIN conversations c ON c.id=o.conversation
          JOIN messages m ON m.operation=o.id AND m.speaker='owner' WHERE o.id=?`, id);
  }
  history(id, limit = 24) {
    const current = this.turnInput(id);
    return this.all(`SELECT m.speaker,m.content,m.created,
        CASE WHEN m.speaker='owner' THEN (
          SELECT json_group_array(content ORDER BY seq) FROM run_steering WHERE operation=m.operation AND applied IS NOT NULL
        ) END AS steering
      FROM messages m JOIN operations o ON o.id=m.operation
      WHERE m.conversation=? AND m.operation<>? AND o.state='completed' ORDER BY m.seq DESC LIMIT ?`,
      current.conversation, id, limit).reverse().map(({ steering, ...row }) => {
        const guidance = steering ? JSON.parse(steering) : [];
        return guidance.length ? { ...row, guidance } : row;
      });
  }
  addMessage(conversation, operation, speaker, content, created) {
    this.run('INSERT INTO messages (id,conversation,operation,speaker,content,created) VALUES (?,?,?,?,?,?)',
      randomUUID(), conversation, operation, speaker, content, created);
  }
  appendEvent(id, kind, data) {
    this.run('INSERT INTO events(operation,kind,data,at) VALUES (?,?,?,?)', id, kind, JSON.stringify(data), this.clock());
  }
  turnTiming(profile, conversation) {
    this.conversation(profile, conversation);
    return this.all(`SELECT o.created,o.state,e.data FROM operations o JOIN events e ON e.operation=o.id AND e.kind='timing'
      WHERE o.conversation=? ORDER BY o.created DESC,e.seq DESC LIMIT 10`, conversation)
      .map(row => ({ created: row.created, state: row.state, ...JSON.parse(row.data) }));
  }
  events(profile, id, after) {
    this.operation(profile, id);
    return this.all('SELECT seq,kind,data,at FROM events WHERE operation=? AND seq>? ORDER BY seq LIMIT 200', id, after);
  }
  queueSteering(operation, key, content) {
    return this.transaction(() => {
      const current = this.one('SELECT state FROM operations WHERE id=?', operation);
      if (current?.state !== 'running') throw new Rejected(409, 'This run is not accepting guidance.');
      const count = this.one('SELECT count(*) AS total FROM run_steering WHERE operation=?', operation).total;
      if (count >= 8) throw new Rejected(409, 'This run already has eight steering messages.');
      const row = { id: randomUUID(), content, created: this.clock() };
      this.run('INSERT INTO run_steering(id,operation,client_key,content,created) VALUES (?,?,?,?,?)',
        row.id, operation, key, row.content, row.created);
      this.appendEvent(operation, 'steered', { accepted: true, steer_id: row.id });
      return row;
    });
  }
  applySteering(operation, id) {
    return this.transaction(() => {
      const updated = this.run('UPDATE run_steering SET applied=? WHERE operation=? AND id=? AND applied IS NULL',
        this.clock(), operation, id);
      if (updated.changes) this.appendEvent(operation, 'steer.applied', { steer_id: id });
      return Boolean(updated.changes);
    });
  }
  claim(id) {
    return this.transaction(() => {
      if (!this.run("UPDATE operations SET state='running' WHERE id=? AND state='queued'", id).changes) return false;
      this.appendEvent(id, 'running', {});
      return true;
    });
  }
  finish(id, state, { reply, error } = {}) {
    return this.transaction(() => this.finishLocked(id, state, reply, error));
  }
  finishLocked(id, state, reply, error) {
    const operation = this.one('SELECT conversation,state FROM operations WHERE id=?', id);
    if (!operation || !['queued', 'running'].includes(operation.state)) return false;
    const now = this.clock();
    if (reply && state === 'completed') this.addMessage(operation.conversation, id, 'companion', reply, now);
    this.run('UPDATE operations SET state=?,ended=?,error=? WHERE id=?', state, now, error ?? null, id);
    this.appendEvent(id, state, error ? { error } : {});
    return true;
  }
  recover() {
    return this.transaction(() => {
      for (const { id } of this.all("SELECT id FROM operations WHERE state IN ('running','queued')")) {
        this.finishLocked(id, 'interrupted', undefined, 'The service stopped before this turn finished. Inspect the conversation before retrying.');
      }
    });
  }
  commitments(profile) {
    this.profile(profile);
    return this.all('SELECT id,summary,evidence,created FROM commitments WHERE profile=? ORDER BY created DESC,id', profile);
  }
  facts(profile, limit = 100) {
    this.profile(profile);
    return this.all(`SELECT old.id,old.statement,old.quote,old.evidence,old.created FROM facts old
      WHERE old.profile=? AND NOT EXISTS (SELECT 1 FROM facts newer WHERE newer.supersedes=old.id)
      AND NOT EXISTS (SELECT 1 FROM forgotten_facts f WHERE f.id=old.id)
      ORDER BY old.seq DESC LIMIT ?`, profile, limit);
  }
  remember(input) {
    return this.transaction(() => this.rememberLocked(input));
  }
  rememberLocked({ profile, evidence, statement, quote, supersedes = null }) {
    const clean = text(statement, 'Fact', 500);
    const exact = text(quote, 'Owner quote', 500);
    if (typeof evidence !== 'string') throw new Rejected(400, 'An owner message ID is required.');
    const row = this.one(`SELECT m.content FROM messages m JOIN conversations c ON m.conversation=c.id
       WHERE m.id=? AND c.profile=? AND m.speaker='owner'`, evidence, profile);
    if (!row) throw new Rejected(404, 'Owner message not found.');
    if (!row.content.includes(exact)) throw new Rejected(422, 'The quote must appear verbatim in the owner message.');
    if (supersedes !== null) {
      if (typeof supersedes !== 'string') throw new Rejected(400, 'Invalid fact ID.');
      const prior = this.one(`SELECT id FROM facts WHERE id=? AND profile=?
        AND NOT EXISTS (SELECT 1 FROM facts newer WHERE newer.supersedes=facts.id)
        AND NOT EXISTS (SELECT 1 FROM forgotten_facts f WHERE f.id=facts.id)`, supersedes, profile);
      if (!prior) throw new Rejected(404, 'An active fact to correct was not found.');
    }
    const existing = this.one(`SELECT old.id,old.statement,old.quote,old.evidence,old.created FROM facts old
      WHERE old.profile=? AND old.statement=? AND old.quote=? AND old.evidence=?
      AND NOT EXISTS (SELECT 1 FROM facts newer WHERE newer.supersedes=old.id)
      AND NOT EXISTS (SELECT 1 FROM forgotten_facts f WHERE f.id=old.id)`, profile, clean, exact, evidence);
    if (existing && supersedes === null) return existing;
    const result = { id: randomUUID(), statement: clean, quote: exact, evidence, created: this.clock() };
    this.run('INSERT INTO facts(id,profile,statement,quote,evidence,supersedes,created) VALUES (?,?,?,?,?,?,?)',
      result.id, profile, clean, exact, evidence, supersedes, result.created);
    return result;
  }
  forget(profile, id) {
    if (!this.one('SELECT 1 FROM facts WHERE id=? AND profile=?', id, profile)) throw new Rejected(404, 'Fact not found.');
    this.run('INSERT INTO forgotten_facts VALUES (?,?) ON CONFLICT(id) DO NOTHING', id, this.clock());
    return { id, status: 'forgotten' };
  }
  recallTranscript(profile, query, excludeOperation = null) {
    this.profile(profile);
    return recallTranscript(this, profile, text(query, 'Recall query', 150), excludeOperation);
  }
  searchOwnerMessages(profile, query, limit = 20) {
    this.profile(profile);
    const needle = text(query, 'Search query', 150);
    return this.all(`SELECT m.id,m.conversation,m.speaker,m.content,m.created FROM messages m
      JOIN conversations c ON m.conversation=c.id WHERE c.profile=? AND m.speaker='owner'
      AND instr(lower(m.content),lower(?))>0 ORDER BY m.seq DESC LIMIT ?`, profile, needle, limit);
  }
  commit(id, call, summary) {
    const clean = text(summary, 'Commitment', 300);
    return this.transaction(() => {
      const previous = this.one('SELECT args,result FROM receipts WHERE operation=? AND call=?', id, call);
      if (previous) {
        if (previous.args !== clean) throw new Rejected(409, 'Tool call already used for a different commitment.');
        return JSON.parse(previous.result);
      }
      if (this.one('SELECT state FROM operations WHERE id=?', id)?.state !== 'running') {
        throw new Rejected(409, 'The turn is no longer active.');
      }
      const turn = this.turnInput(id);
      const existing = this.one('SELECT id FROM commitments WHERE evidence=? AND summary=? ORDER BY created,rowid LIMIT 1',
        turn.evidence, clean);
      const result = { status: 'committed', id: existing?.id ?? randomUUID(), evidence: turn.evidence };
      if (!existing) {
        this.run('INSERT INTO commitments VALUES (?,?,?,?,?)', result.id, turn.profile, clean, turn.evidence, this.clock());
      }
      this.run('INSERT INTO receipts VALUES (?,?,?,?)', id, call, clean, JSON.stringify(result));
      return result;
    });
  }
}
