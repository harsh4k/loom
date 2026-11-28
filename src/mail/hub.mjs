// Wires the mail work into the hub: the Google sign-in, a Gmail client per address, the mail
// desk and daily brief jobs, and the sender that delivers an approved email.
import path from 'node:path';
import { createEngine } from '../engine.mjs';
import { createGoogleAccount } from '../google/account.mjs';
import { createInboxReviewer, openInbox } from '../inbox.mjs';
import { createDailyBriefJob } from '../jobs/daily-brief.mjs';
import { createMailDeskJob } from '../jobs/mail-desk.mjs';
import { openLedger } from '../ledger.mjs';
import { createNotifier } from '../notify.mjs';
import { openStore } from '../store.mjs';
import { createGmail } from './gmail.mjs';

export const GOOGLE_FILE = 'google.json';
export const MAIL_STATE_FILE = 'mail-state.json';
// Google sends the browser back here after sign-in. A Desktop app client accepts any loopback port.
export const GOOGLE_REDIRECT_URI = 'http://127.0.0.1:4173/google/callback';

export function createMailParts({ dataDir, database, fetch: fetchImpl = fetch, engine = createEngine(), notify = createNotifier(), nameOf = (id) => id }) {
  const dbPath = path.join(dataDir, database);
  const google = createGoogleAccount({ file: path.join(dataDir, GOOGLE_FILE), redirectUri: GOOGLE_REDIRECT_URI, fetch: fetchImpl });
  const gmailFor = (address) => createGmail({ accessToken: () => google.accessToken(address), fetch: fetchImpl });

  // Sends an approved reply in its thread, recorded in the change log first.
  async function sendEmail({ meta, body, jobId, runId }) {
    if (!google.connected(meta.account)) throw new Error(`${meta.account} isn’t connected any more.`);
    const gmail = gmailFor(meta.account);
    const original = await gmail.getMessage(meta.messageId);
    const ledger = openLedger(dbPath);
    try {
      const change = ledger.begin({ runId: runId || 'inbox', jobId: jobId || 'inbox', target: 'gmail-send', targetId: original.threadId, field: 'reply', label: `Reply to ${meta.to}`, before: null, after: { to: meta.to, subject: meta.subject } });
      try {
        const sent = await gmail.sendReply({ from: meta.account, to: meta.to, original, body });
        ledger.applied(change.id, { targetId: sent.threadId });
        return { summary: `Sent to ${meta.to}.` };
      } catch (error) { ledger.failed(change.id, error?.message); throw error; }
    } finally { ledger.close(); }
  }
  const senders = { email: sendEmail };

  const mailDesk = createMailDeskJob({
    google, gmailFor, engine,
    openInbox: () => openInbox(dbPath),
    openLedger: () => openLedger(dbPath),
    reviewerFor: (inbox) => createInboxReviewer({ inbox, senders }),
    stateFile: path.join(dataDir, MAIL_STATE_FILE),
  });
  const dailyBrief = createDailyBriefJob({
    notify, nameOf,
    readSnapshot: () => { const store = openStore(dbPath); try { return store.getSnapshot(); } finally { store.close(); } },
    readInbox: () => { const inbox = openInbox(dbPath); try { return { waiting: inbox.waitingCount(), items: inbox.list() }; } finally { inbox.close(); } },
  });

  return {
    google, senders,
    jobs: { 'mail-desk': mailDesk, 'daily-brief': dailyBrief },
    // An automation that needs a signed-in account waits until one of its addresses is connected.
    isReady: (automation, profile) => automation.needsConnection !== 'google'
      || profile.mail.accounts.some((account) => google.connected(account.address)),
  };
}
