import { localDate } from '../dates.mjs';
import { getProfile } from '../profile.mjs';
import { askedToStop, outboundProblem } from './guards.mjs';

const BOUNCER = /^(mailer-daemon|postmaster)(?:[+._-][^@]*)?@/i;

export function footer({ signature, contactUrl }) {
  return [signature, contactUrl ? `Tell us about your business: ${contactUrl}` : '',
    'If you’d rather not hear from us, reply “stop” and we won’t write again.'].filter(Boolean).join('\n');
}

export function coldEmailProblem(subject, body, settings, to, secrets) {
  return outboundProblem(`${subject}\n${body}`, { threadText: settings.contactUrl, allowedAddresses: [settings.account, to], secrets });
}

// Any inbound reply ends the sequence. Prefer an opt-out if the thread has more than one reply.
export function recordThreadResponse(leads, lead, thread, account) {
  const incoming = thread.filter((message) => message.from.email && message.from.email !== account && !message.labels?.includes('SENT'));
  const optOut = incoming.find((message) => !BOUNCER.test(message.from.email) && askedToStop(message));
  if (optOut) {
    leads.optOut(lead.email);
    if (optOut.from.email !== lead.email) leads.optOut(optOut.from.email);
    return 'optout';
  }
  if (incoming.some((message) => BOUNCER.test(message.from.email))) {
    // A wrong or missing mailbox: a lead with a phone number goes to the call list instead.
    if (lead.phone) leads.setState(lead.id, 'call', 'The email bounced (wrong or missing address). Call instead.');
    else leads.setState(lead.id, 'bounced', 'The email bounced (wrong or missing address).');
    return 'bounced';
  }
  if (incoming.length) {
    leads.setState(lead.id, 'replied', 'They replied to the email.');
    return 'replied';
  }
  return null;
}

export function createColdEmailSender({ openLeads, openLedger, google, gmailFor, profile = getProfile, now = () => Date.now() }) {
  return async function sendColdEmail({ meta, body, jobId, runId }) {
    const { coldMail: settings, timeZone } = profile();
    if (meta.account !== settings.account || !google.connected(meta.account)) throw new Error('The sending Gmail account changed or was disconnected.');
    if (!settings.contactUrl || !settings.signature) throw new Error('Set a contact link and a signature before sending cold mail.');
    const leads = openLeads();
    try {
      const lead = leads.get(meta.leadId);
      const expected = meta.step === 0 ? 'new' : 'emailing';
      if (!lead || lead.state !== expected || lead.step !== meta.step || lead.email !== meta.to || leads.isOptedOut(meta.to)) {
        throw new Error('This lead is no longer eligible for this email.');
      }
      if (meta.step > settings.followUpDays.length) throw new Error('This follow-up is no longer scheduled.');
      if (!body.trim() || (meta.step === 0 && !meta.subject.trim())) throw new Error('Add a subject and message before sending.');
      const ending = footer(settings);
      const message = body.trim().endsWith(ending) ? body.trim() : `${body.trim()}\n\n${ending}`;
      const problem = coldEmailProblem(meta.subject, message, settings, meta.to, google.secrets());
      if (problem) throw new Error(`Check this email before sending because ${problem}.`);

      const gmail = gmailFor(meta.account);
      let original;
      if (meta.step > 0) {
        if (!lead.threadId || !lead.lastMessageId) throw new Error('Could not find the earlier cold email.');
        original = await gmail.getMessage(lead.lastMessageId);
        if (original.threadId !== lead.threadId) throw new Error('The earlier email belongs to another thread.');
        const thread = await gmail.getThread(lead.threadId);
        if (recordThreadResponse(leads, lead, thread, meta.account)) throw new Error('The lead has a reply or a bounce. The follow-up was stopped.');
      }
      const day = localDate(new Date(now()), timeZone);
      if (!leads.reserveSend({ leadId: lead.id, email: lead.email, step: meta.step, day, cap: settings.perDay })) {
        throw new Error('The daily cap is reached or this email has already been attempted.');
      }
      const ledger = openLedger();
      try {
        const change = ledger.begin({
          runId: runId || 'inbox', jobId: jobId || 'cold-mail', target: 'gmail-send',
          targetId: lead.threadId ?? lead.id, field: 'cold-email', label: `Cold email to ${meta.to}`,
          after: { to: meta.to, subject: original?.subject ?? meta.subject, step: meta.step },
        });
        try {
          const draft = { from: meta.account, to: meta.to, body: message };
          const sent = original ? await gmail.sendReply({ ...draft, original }) : await gmail.sendNew({ ...draft, subject: meta.subject });
          if (!sent.id || !sent.threadId) throw new Error('Gmail did not confirm the message and thread IDs.');
          leads.markSent(lead.id, { step: meta.step + 1, threadId: sent.threadId, messageId: sent.id });
          ledger.applied(change.id, { targetId: sent.threadId });
          return { summary: `Sent to ${meta.to}.` };
        } catch (error) {
          ledger.failed(change.id, 'Gmail did not complete with a confirmed send. Check Sent before resending.');
          throw new Error('Could not confirm delivery through Gmail. Check Sent before resending.', { cause: error });
        }
      } finally { ledger.close(); }
    } finally { leads.close(); }
  };
}
