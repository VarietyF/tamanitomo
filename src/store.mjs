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
        seq INTEGER PRIMARY KEY, operation TEXT NOT NULL REFERENCES operations(id), kind TEXT NOT NULL, data TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS events_operation ON events(operation, seq);
      CREATE TABLE IF NOT EXISTS commitments (
        id TEXT PRIMARY KEY, profile TEXT NOT NULL REFERENCES profiles(id), summary TEXT NOT NULL,
        evidence TEXT NOT NULL REFERENCES messages(id), created INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS commitments_profile ON commitments(profile, created);
      CREATE TABLE IF NOT EXISTS receipts (
        operation TEXT NOT NULL REFERENCES operations(id), call TEXT NOT NULL, args TEXT NOT NULL, result TEXT NOT NULL,
        PRIMARY KEY(operation, call)
      ) STRICT;
    `);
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
    return this.all('SELECT id,place,channel,created FROM conversations WHERE profile=? ORDER BY created DESC,id', profile);
  }
  addConversation(profile, input) {
    this.profile(profile);
    const row = { id: randomUUID(), profile, channel: 'workspace',
      place: input.place ? text(input.place, 'Conversation name', 60) : 'Chat', created: this.clock() };
    this.run('INSERT INTO conversations VALUES (?,?,?,?,?)', row.id, row.profile, row.channel, row.place, row.created);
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
  accept(profile, conversation, input) {
    this.conversation(profile, conversation);
    const key = text(input.key, 'Request key', 128);
    const body = text(input.text, 'Message', 12000);
    return this.transaction(() => {
      const old = this.one('SELECT id,input FROM operations WHERE conversation=? AND client_key=?', conversation, key);
      if (old) {
        if (old.input !== body) throw new Rejected(409, 'Request key already names a different message.');
        return { operation: this.operation(profile, old.id), created: false };
      }
      if (this.one("SELECT 1 FROM operations WHERE conversation=? AND state IN ('queued','running')", conversation)) {
        throw new Rejected(409, 'This conversation already has a running turn.');
      }
      const id = randomUUID();
      const now = this.clock();
      this.run("INSERT INTO operations VALUES (?,?,?,?,'queued',?,NULL,NULL)", id, conversation, key, body, now);
      this.addMessage(conversation, id, 'owner', body, now);
      this.appendEvent(id, 'queued', {});
      return { operation: this.operation(profile, id), created: true };
    });
  }
  messages(profile, conversation, limit = 100) {
    this.conversation(profile, conversation);
    return this.all('SELECT id,speaker,content,created FROM messages WHERE conversation=? ORDER BY seq DESC LIMIT ?',
      conversation, limit).reverse();
  }
  turnInput(id) {
    return this.one(`SELECT o.input,o.conversation,c.profile,m.id AS evidence
          FROM operations o JOIN conversations c ON c.id=o.conversation
          JOIN messages m ON m.operation=o.id AND m.speaker='owner' WHERE o.id=?`, id);
  }
  history(id, limit = 24) {
    const current = this.turnInput(id);
    return this.all(`SELECT m.speaker,m.content,m.created FROM messages m
          JOIN operations o ON o.id=m.operation
          WHERE m.conversation=? AND m.operation<>? AND o.state='completed' ORDER BY m.seq DESC LIMIT ?`,
      current.conversation, id, limit).reverse();
  }
  addMessage(conversation, operation, speaker, content, created) {
    this.run('INSERT INTO messages (id,conversation,operation,speaker,content,created) VALUES (?,?,?,?,?,?)',
      randomUUID(), conversation, operation, speaker, content, created);
  }
  appendEvent(id, kind, data) {
    this.run('INSERT INTO events(operation,kind,data) VALUES (?,?,?)', id, kind, JSON.stringify(data));
  }
  events(profile, id, after) {
    this.operation(profile, id);
    return this.all('SELECT seq,kind,data FROM events WHERE operation=? AND seq>? ORDER BY seq LIMIT 200', id, after);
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
      const result = { status: 'committed', id: randomUUID(), evidence: turn.evidence };
      this.run('INSERT INTO commitments VALUES (?,?,?,?,?)', result.id, turn.profile, clean, turn.evidence, this.clock());
      this.run('INSERT INTO receipts VALUES (?,?,?,?)', id, call, clean, JSON.stringify(result));
      return result;
    });
  }
}
