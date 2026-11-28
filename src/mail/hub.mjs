// Wires the mail work into the hub: the Google sign-in, a Gmail client per address, the mail
// desk and daily brief jobs, and the sender that delivers an approved email.
import path from 'node:path';
import { createEngine } from '../engine.mjs';
import { createGoogleAccount } from '../google/account.mjs';
import { createInboxReviewer, openInbox } from '../inbox.mjs';
import { createColdMailJob } from '../jobs/cold-mail.mjs';
import { findLeads } from '../leads/osm.mjs';
import { openLeads } from '../leads/store.mjs';
import { createColdEmailSender } from './cold-email.mjs';
import { askedToStop } from './guards.mjs';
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

  const openLeadStore = () => openLeads(dbPath);
  const withLeads = (operation) => {
    const leads = openLeadStore();
    try { return operation(leads); } finally { leads.close(); }
  };
  const isOptedOut = (email) => withLeads((leads) => leads.isOptedOut(email));
  const recordOptOut = (email) => withLeads((leads) => leads.optOut(email));

  // Sends an approved reply in its thread, recorded in the change log first.
  async function sendEmail({ meta, body, jobId, runId }) {
    if (!google.connected(meta.account)) throw new Error(`${meta.account} isn’t connected any more.`);
    const gmail = gmailFor(meta.account);
    const original = await gmail.getMessage(meta.messageId);
    if (askedToStop(original)) recordOptOut(original.from.email);
    if (isOptedOut(original.from.email) || isOptedOut(meta.to)) throw new Error('They asked not to be emailed.');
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
  const senders = {
    email: sendEmail,
    'cold-email': createColdEmailSender({ openLeads: openLeadStore, openLedger: () => openLedger(dbPath), google, gmailFor }),
  };
  const openBox = () => openInbox(dbPath);
  const reviewerFor = (inbox) => createInboxReviewer({ inbox, senders });

  const coldMail = createColdMailJob({
    google, gmailFor, engine, openLeads: openLeadStore, openInbox: openBox, reviewerFor,
    findLeads: (options) => findLeads({ ...options, fetch: fetchImpl }),
    callListFile: path.join(dataDir, 'call-list.csv'),
  });
  const mailDesk = createMailDeskJob({
    google, gmailFor, engine,
    openInbox: openBox, reviewerFor, recordOptOut, isOptedOut,
    openLedger: () => openLedger(dbPath),
    stateFile: path.join(dataDir, MAIL_STATE_FILE),
  });
  const dailyBrief = createDailyBriefJob({
    notify, nameOf,
    readSnapshot: () => { const store = openStore(dbPath); try { return store.getSnapshot(); } finally { store.close(); } },
    readInbox: (sinceIso) => {
      const inbox = openInbox(dbPath);
      try { return { waiting: inbox.waitingCount(), items: inbox.list(), ...(sinceIso ? inbox.countsSince(sinceIso) : {}) }; }
      finally { inbox.close(); }
    },
  });

  return {
    google, senders,
    jobs: { 'mail-desk': mailDesk, 'daily-brief': dailyBrief, 'cold-mail': coldMail },
    // An automation that needs a signed-in account waits until one of its addresses is connected.
    isReady: (automation, profile) => automation.needsConnection !== 'google'
      || (automation.id === 'cold-mail' ? google.connected(profile.coldMail.account)
        : profile.mail.accounts.some((account) => google.connected(account.address))),
  };
}
