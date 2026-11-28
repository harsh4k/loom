// The approval inbox. Anything an automation wants to send out of this PC (an email, a post, a
// comment reply) waits here until the person approves it in Loom. Each item is sent at most
// once: approving claims it ("sending") before the sender runs, so a double click, a second
// window or a crash mid-send can never send it twice. An item that was mid-send when the hub
// stopped is marked failed when the hub next starts (recoverInterrupted), because it may already
// have gone out.
import { DatabaseSync } from 'node:sqlite';

export const STATES = Object.freeze(['awaiting', 'sending', 'sent', 'discarded', 'failed']);
const BODY_LIMIT = 20_000;
const LIST_LIMIT = 100;
const text = (value, limit) => String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').slice(0, limit);
const line = (value, limit) => text(value, limit).replace(/[\r\n\t]+/g, ' ').trim();

export class InboxError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

function asItem(row) {
  if (!row) return null;
  let meta = {};
  try { meta = JSON.parse(row.meta_json) ?? {}; } catch { meta = {}; }
  return {
    id: Number(row.id),
    jobId: row.job_id,
    runId: row.run_id,
    kind: row.kind,
    title: row.title,
    meta,
    body: row.body,
    state: row.state,
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// `meta` is what the sender needs besides the body (for an email: to and subject). It is shown
// but not editable; only the body can be edited before approving.
function cleanMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  const result = {};
  for (const [key, value] of Object.entries(meta).slice(0, 12)) {
    if (/^[a-z][a-zA-Z0-9]{0,30}$/.test(key) && ['string', 'number', 'boolean'].includes(typeof value)) {
      result[key] = typeof value === 'string' ? line(value, 500) : value;
    }
  }
  return result;
}

export function openInbox(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS inbox_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      dedupe_key TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      meta_json TEXT NOT NULL,
      body TEXT NOT NULL,
      state TEXT NOT NULL,
      note TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS inbox_state ON inbox_items(state, id);
  `);
  const get = db.prepare('SELECT * FROM inbox_items WHERE id = ?');
  const byKey = db.prepare('SELECT * FROM inbox_items WHERE dedupe_key = ?');
  const now = () => new Date().toISOString();

  // Moves an item from one state to the next only if it is still in the state expected, so two
  // decisions on the same item can't both win.
  function move(id, from, to, note = null) {
    const result = db.prepare('UPDATE inbox_items SET state = ?, note = ?, updated_at = ? WHERE id = ? AND state = ?')
      .run(to, note === null ? null : text(note, 500), now(), id, from);
    return result.changes === 1;
  }

  return {
    // Called once by the hub as it starts, before anything can send: an item still "sending" was
    // cut off by the last stop and may already be out, so it is never sent again unasked. Only
    // the starting hub may call this; another handle opened mid-send would misreport a live send.
    recoverInterrupted() {
      return db.prepare(`UPDATE inbox_items SET state = 'failed', note = ?, updated_at = ? WHERE state = 'sending'`)
        .run('Loom stopped while sending this. Check whether it went out before sending it again by hand.', now()).changes;
    },
    // A job adds an item for review. The same `key` from the same job is added once, so a job
    // that runs again does not fill the inbox with duplicates. Returns the item.
    add({ jobId, runId, kind, key, title, meta = {}, body }) {
      const dedupe = `${line(jobId, 80)}:${line(key, 200)}`;
      if (!line(jobId, 80) || !line(kind, 40) || !line(key, 200)) throw new RangeError('An inbox item needs a job, a kind and a key.');
      const existing = byKey.get(dedupe);
      if (existing) return asItem(existing);
      const stamp = now();
      const result = db.prepare(`INSERT INTO inbox_items (job_id, run_id, kind, dedupe_key, title, meta_json, body, state, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'awaiting', ?, ?)`).run(
        line(jobId, 80), line(runId, 80), line(kind, 40), dedupe, line(title, 200) || 'Untitled',
        JSON.stringify(cleanMeta(meta)), text(body, BODY_LIMIT), stamp, stamp,
      );
      return asItem(get.get(result.lastInsertRowid));
    },
    get: (id) => asItem(get.get(id)),
    find: (jobId, key) => asItem(byKey.get(`${line(jobId, 80)}:${line(key, 200)}`)),
    // Waiting items first (oldest first), then the most recent decisions.
    list(limit = LIST_LIMIT) {
      const cap = Math.min(limit, LIST_LIMIT);
      const waiting = db.prepare(`SELECT * FROM inbox_items WHERE state = 'awaiting' ORDER BY id LIMIT ?`).all(cap);
      const decided = db.prepare(`SELECT * FROM inbox_items WHERE state != 'awaiting' ORDER BY updated_at DESC, id DESC LIMIT ?`).all(Math.max(0, cap - waiting.length));
      return [...waiting, ...decided].map(asItem);
    },
    waitingCount: () => Number(db.prepare(`SELECT COUNT(*) AS count FROM inbox_items WHERE state = 'awaiting'`).get().count),
    countsSince(isoTimestamp) {
      const rows = db.prepare(`SELECT state, COUNT(*) AS count FROM inbox_items WHERE updated_at >= ? AND state IN ('sent', 'failed') GROUP BY state`).all(String(isoTimestamp));
      const counts = { sent: 0, failed: 0 };
      for (const row of rows) counts[row.state] = Number(row.count);
      return counts;
    },
    edit(id, body) {
      const result = db.prepare(`UPDATE inbox_items SET body = ?, updated_at = ? WHERE id = ? AND state = 'awaiting'`).run(text(body, BODY_LIMIT), now(), id);
      if (result.changes !== 1) throw new InboxError('Only an item that is still waiting can be edited.', 'NOT_WAITING');
      return asItem(get.get(id));
    },
    claim: (id) => move(id, 'awaiting', 'sending'),
    markSent: (id, note) => move(id, 'sending', 'sent', note),
    markFailed: (id, note) => move(id, 'sending', 'failed', note),
    discard: (id) => move(id, 'awaiting', 'discarded'),
    close: () => db.close(),
  };
}

// Decisions on inbox items. `senders` maps an item kind (for example 'email') to the function
// that sends it; a kind with no sender yet can be read, edited and discarded but not sent.
export function createInboxReviewer({ inbox, senders = {} }) {
  function current(id) {
    const item = inbox.get(id);
    if (!item) throw new InboxError('That item is not in the inbox.', 'NOT_FOUND');
    return item;
  }
  return {
    async approve(id) {
      const item = current(id);
      if (item.state !== 'awaiting') throw new InboxError(`This item was already ${item.state}.`, 'ALREADY_DECIDED');
      const send = senders[item.kind];
      if (typeof send !== 'function') throw new InboxError(`Loom can't send ${item.kind} items yet. Nothing was sent.`, 'NO_SENDER');
      if (!inbox.claim(id)) throw new InboxError('This item is already being sent.', 'BUSY');
      try {
        const outcome = await send({ meta: item.meta, body: item.body, title: item.title, id: item.id, jobId: item.jobId, runId: item.runId });
        const note = String(outcome?.summary ?? 'Sent.').slice(0, 500);
        inbox.markSent(id, note);
        return { item: inbox.get(id), summary: note };
      } catch (error) {
        // Not retried: a send that failed part-way may still have gone out.
        const note = `Not sent: ${String(error?.message ?? 'unexpected error').slice(0, 300)}`;
        inbox.markFailed(id, note);
        return { item: inbox.get(id), summary: note };
      }
    },
    discard(id) {
      const item = current(id);
      if (!inbox.discard(id)) throw new InboxError(`This item was already ${item.state}.`, 'ALREADY_DECIDED');
      return { item: inbox.get(id), summary: 'Discarded. Nothing was sent.' };
    },
    edit(id, body) {
      current(id);
      return { item: inbox.edit(id, body), summary: 'Saved.' };
    },
  };
}
