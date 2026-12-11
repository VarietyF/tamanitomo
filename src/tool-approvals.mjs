import { randomUUID } from 'node:crypto';
import { Rejected, text } from './store.mjs';

const reviewedTools = new Set(['record_commitment', 'record_open_loop', 'answer_investigation']);
const choices = ['once', 'deny'];

function publicRequest(row) {
  return { request_id: row.id, operation: row.operation, tool: row.tool, arguments: JSON.parse(row.args),
    choices, expires_at: row.expires / 1000 };
}

export class ToolApprovals {
  constructor(store) {
    this.store = store;
    this.waiters = new Map();
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS tool_review_policy (
        profile TEXT PRIMARY KEY REFERENCES profiles(id), enabled INTEGER NOT NULL CHECK(enabled IN (0,1))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tool_approval_requests (
        id TEXT PRIMARY KEY, operation TEXT NOT NULL REFERENCES operations(id),
        profile TEXT NOT NULL REFERENCES profiles(id), call TEXT NOT NULL, tool TEXT NOT NULL, args TEXT NOT NULL,
        expires INTEGER NOT NULL, decision TEXT CHECK(decision IN ('once','deny','expired','interrupted')),
        UNIQUE(operation,call)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS tool_approval_pending_profile ON tool_approval_requests(profile,expires) WHERE decision IS NULL;
    `);
  }
  enabled(profile) {
    return Boolean(this.store.one('SELECT enabled FROM tool_review_policy WHERE profile=?', profile)?.enabled);
  }
  configure(profile, enabled) {
    this.store.profile(profile);
    if (typeof enabled !== 'boolean') throw new Rejected(400, 'Specify whether to review companion writes.');
    this.store.run(`INSERT INTO tool_review_policy VALUES (?,?) ON CONFLICT(profile)
      DO UPDATE SET enabled=excluded.enabled`, profile, Number(enabled));
    return this.state(profile);
  }
  state(profile) {
    this.store.profile(profile);
    return { enabled: this.enabled(profile), pending: this.pending(profile) };
  }
  pending(profile, operation = null) {
    return this.store.all(`SELECT a.* FROM tool_approval_requests a JOIN operations o ON o.id=a.operation
      WHERE a.profile=? AND a.decision IS NULL AND a.expires>? AND o.state='running'
      AND (? IS NULL OR a.operation=?) ORDER BY a.expires,a.rowid`, profile, this.store.clock(), operation, operation)
      .map(publicRequest);
  }
  recover() {
    this.store.run("UPDATE tool_approval_requests SET decision='interrupted' WHERE decision IS NULL");
  }
  settle(row, choice) {
    const changed = this.store.transaction(() => {
      const changed = this.store.run('UPDATE tool_approval_requests SET decision=? WHERE id=? AND decision IS NULL', choice, row.id);
      if (changed.changes) this.store.appendEvent(row.operation, 'approval.responded',
        { request_id: row.id, choice, resolved: 1 });
      return Boolean(changed.changes);
    });
    this.waiters.get(row.id)?.(choice);
    return changed;
  }
  respond(profile, operation, input) {
    const alias = typeof input.choice === 'string' ? input.choice.trim().toLowerCase() : '';
    const choice = ['approve', 'approved', 'allow'].includes(alias) ? 'once' : alias;
    if (!choices.includes(choice) || input.all || input.resolve_all) {
      throw new Rejected(400, 'Choose once or deny for one action.');
    }
    const id = input.request_id == null ? null : text(input.request_id, 'Approval request ID', 128);
    let row;
    if (id) {
      row = this.store.one('SELECT * FROM tool_approval_requests WHERE profile=? AND id=? AND (? IS NULL OR operation=?)',
        profile, id, operation, operation);
      if (!row) throw new Rejected(404, 'Approval request not found.');
      if (row.decision === choice) return { request_id: row.id, choice, resolved: 1 };
    } else {
      const pending = this.pending(profile, operation);
      if (pending.length !== 1) throw new Rejected(409, 'Choose one exact pending approval.');
      row = this.store.one('SELECT * FROM tool_approval_requests WHERE id=?', pending[0].request_id);
    }
    const running = this.store.one("SELECT 1 FROM operations WHERE id=? AND state='running'", row.operation);
    if (row.decision || !running || !this.waiters.has(row.id) || row.expires <= this.store.clock()) {
      throw new Rejected(409, 'This approval is no longer pending.');
    }
    this.settle(row, choice);
    return { request_id: row.id, choice, resolved: 1 };
  }
  async review({ operation, profile, tool, call, args, signal, notify }) {
    if (!reviewedTools.has(tool)) return;
    signal.throwIfAborted();
    const serialized = JSON.stringify(args);
    const previous = this.store.one('SELECT * FROM tool_approval_requests WHERE operation=? AND call=?', operation, call);
    if (previous && (previous.tool !== tool || previous.args !== serialized)) {
      return { block: true, reason: 'This approval was issued for a different tool call.' };
    }
    if (previous?.decision === 'once') return;
    if (previous) return { block: true, reason: 'This tool call has already been reviewed.' };
    if (!this.enabled(profile)) return;
    const row = { id: randomUUID(), operation, profile, tool, args: serialized, expires: this.store.clock() + 120_000 };
    this.store.transaction(() => {
      this.store.run(`INSERT INTO tool_approval_requests(id,operation,profile,call,tool,args,expires)
        VALUES (?,?,?,?,?,?,?)`, row.id, operation, profile, call, tool, serialized, row.expires);
      this.store.appendEvent(operation, 'approval.request', publicRequest(row));
    });
    const waiting = Promise.withResolvers();
    this.waiters.set(row.id, decision => {
      this.waiters.delete(row.id);
      waiting.resolve(decision);
      notify?.();
    });
    const cancelled = () => this.settle(row, 'interrupted');
    const timer = setTimeout(() => this.settle(row, 'expired'), 120_000);
    timer.unref();
    signal.addEventListener('abort', cancelled, { once: true });
    notify?.();
    try {
      const choice = await waiting.promise;
      if (choice !== 'once') {
        return { block: true, reason: choice === 'deny' ? 'The owner denied this action.' : 'The owner did not approve this action.' };
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancelled);
    }
  }
}
