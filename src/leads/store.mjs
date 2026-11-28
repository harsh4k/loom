// Cold-mail leads, one row per business, in the hub's database. A lead moves
// new -> emailing (step counts sent emails) -> replied | optout | bounced | done,
// or is `call` when it has a phone but no email. A lead is found once and never re-added.
import { DatabaseSync } from 'node:sqlite';

export const STATES = Object.freeze(['new', 'emailing', 'replied', 'optout', 'bounced', 'done', 'call']);

function asLead(row) {
  if (!row) return null;
  return {
    id: row.id, name: row.name, kind: row.kind, email: row.email, phone: row.phone, address: row.address,
    instagram: row.instagram, state: row.state, step: Number(row.step), threadId: row.thread_id,
    lastMessageId: row.last_message_id, lastSentAt: row.last_sent_at, note: row.note, foundAt: row.found_at,
  };
}

export function openLeads(dbPath, { now = () => Date.now() } = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS leads (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, email TEXT NOT NULL, phone TEXT NOT NULL,
      address TEXT NOT NULL, instagram TEXT NOT NULL, state TEXT NOT NULL, step INTEGER NOT NULL DEFAULT 0,
      thread_id TEXT, last_message_id TEXT, last_sent_at TEXT, note TEXT, found_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS leads_state ON leads(state, last_sent_at);
    CREATE INDEX IF NOT EXISTS leads_email ON leads(email, found_at, id);
    CREATE TABLE IF NOT EXISTS lead_optouts (email TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS cold_mail_attempts (
      email TEXT NOT NULL, step INTEGER NOT NULL, day TEXT NOT NULL, PRIMARY KEY (email, step)
    );
    CREATE INDEX IF NOT EXISTS cold_mail_attempts_day ON cold_mail_attempts(day);
    CREATE TABLE IF NOT EXISTS lead_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
  const stamp = () => new Date(now()).toISOString();
  const get = db.prepare('SELECT * FROM leads WHERE id = ?');
  const isOptedOut = (email) => Boolean(email && db.prepare(`SELECT 1 FROM lead_optouts WHERE email = ?
    UNION ALL SELECT 1 FROM leads WHERE email = ? AND state = 'optout' LIMIT 1`).get(email, email));
  return {
    // Adds leads not seen before. Returns how many were new.
    addFound(leads) {
      const insert = db.prepare(`INSERT OR IGNORE INTO leads (id, name, kind, email, phone, address, instagram, state, found_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      let added = 0;
      for (const lead of leads) {
        if (!lead.email && !lead.phone) continue;
        const now = stamp();
        added += Number(insert.run(lead.id, lead.name, lead.kind, lead.email, lead.phone, lead.address, lead.instagram ?? '', lead.email ? (isOptedOut(lead.email) ? 'optout' : 'new') : 'call', now, now).changes);
      }
      return added;
    },
    get: (id) => asLead(get.get(id)),
    isOptedOut,
    optOut(email) {
      if (!email) return;
      db.prepare('INSERT OR IGNORE INTO lead_optouts (email) VALUES (?)').run(email);
      db.prepare("UPDATE leads SET state = 'optout', note = ?, updated_at = ? WHERE email = ?")
        .run('They asked not to be emailed.', stamp(), email);
    },
    waitingFirst: (limit) => db.prepare(`SELECT lead.* FROM leads AS lead
      WHERE lead.state = 'new' AND lead.email != ''
        AND NOT EXISTS (SELECT 1 FROM cold_mail_attempts WHERE email = lead.email)
        AND NOT EXISTS (SELECT 1 FROM lead_optouts WHERE email = lead.email)
        AND NOT EXISTS (SELECT 1 FROM leads AS other WHERE other.email = lead.email AND other.id != lead.id
          AND (other.state != 'new' OR (other.found_at, other.id) < (lead.found_at, lead.id)))
      ORDER BY lead.found_at, lead.id LIMIT ?`).all(limit).map(asLead),
    // `step` is how many emails a lead has had. A lead with `step` emails is due its next one
    // `gapDays[step - 1]` days after the last; after gapDays.length follow-ups it gets no more.
    dueFollowUp(now, gapDays) {
      return db.prepare(`SELECT * FROM leads WHERE state = 'emailing' AND step BETWEEN 1 AND ? ORDER BY last_sent_at`).all(gapDays.length).map(asLead)
        .filter((lead) => now - Date.parse(lead.lastSentAt) >= gapDays[lead.step - 1] * 86_400_000);
    },
    // Closes sequences that finished every scheduled follow-up and stayed quiet past `graceDays`.
    finishCompleted(now, gapDays, graceDays = 14) {
      const cutoff = new Date(now - graceDays * 86_400_000).toISOString();
      return Number(db.prepare(`UPDATE leads SET state = 'done', note = ?, updated_at = ?
        WHERE state = 'emailing' AND step > ? AND last_sent_at IS NOT NULL AND last_sent_at <= ?`)
        .run('Sequence completed with no reply.', stamp(), gapDays.length, cutoff).changes);
    },
    emailing: () => db.prepare(`SELECT * FROM leads WHERE state = 'emailing'`).all().map(asLead),
    // Recorded by the sender after Gmail accepted the mail.
    markSent(id, { step, threadId, messageId }) {
      db.prepare(`UPDATE leads SET state = 'emailing', step = ?, thread_id = COALESCE(?, thread_id), last_message_id = ?, last_sent_at = ?, updated_at = ? WHERE id = ? AND state IN ('new', 'emailing')`)
        .run(step, threadId ?? null, messageId ?? null, stamp(), stamp(), id);
    },
    setState(id, state, note = null) {
      if (!STATES.includes(state)) throw new RangeError('Unknown lead state.');
      db.prepare('UPDATE leads SET state = ?, note = ?, updated_at = ? WHERE id = ? AND state != \'optout\'').run(state, note === null ? null : String(note).slice(0, 300), stamp(), id);
    },
    callList: () => db.prepare(`SELECT * FROM leads WHERE state = 'call' ORDER BY found_at`).all().map(asLead),
    attemptsOn: (day) => Number(db.prepare('SELECT COUNT(*) AS n FROM cold_mail_attempts WHERE day = ?').get(day).n),
    // One atomic reservation covers concurrent approvals and sends with an uncertain Gmail result.
    reserveSend({ leadId, email, step, day, cap }) {
      const result = db.prepare(`INSERT OR IGNORE INTO cold_mail_attempts (email, step, day)
        SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM cold_mail_attempts WHERE day = ?) < ?
          AND EXISTS (SELECT 1 FROM leads WHERE id = ? AND email = ? AND step = ? AND state = ?)
          AND NOT EXISTS (SELECT 1 FROM lead_optouts WHERE email = ?)`)
        .run(email, step, day, day, cap, leadId, email, step, step === 0 ? 'new' : 'emailing', email);
      return result.changes === 1;
    },
    meta: (key) => db.prepare('SELECT value FROM lead_meta WHERE key = ?').get(key)?.value ?? null,
    setMeta: (key, value) => db.prepare('INSERT INTO lead_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value)),
    close: () => db.close(),
  };
}
