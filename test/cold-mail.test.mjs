import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createInboxReviewer, openInbox } from '../src/inbox.mjs';
import { createColdMailJob } from '../src/jobs/cold-mail.mjs';
import { openLeads } from '../src/leads/store.mjs';
import { openLedger } from '../src/ledger.mjs';
import { createColdEmailSender } from '../src/mail/cold-email.mjs';
import { createMailParts } from '../src/mail/hub.mjs';
import { normalizeProfile } from '../src/profile.mjs';

const ACCOUNT = 'studio@example.com';
const CONTACT = 'https://studio.example/contact';
const STOP_LINE = 'If you’d rather not hear from us, reply “stop” and we won’t write again.';
const context = { runId: 'run-1', signal: new AbortController().signal };
const lead = (id, email = `owner${id}@business.example`, phone = '') => ({
  id: `osm:node/${id}`, name: `Business ${id}`, kind: 'cafe', email, phone, address: '',
});

async function setup(t, { found = [lead(1)], autoSend = true, perDay = 15, days = [3, 7], write } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loom-cold-mail-'));
  const dbPath = path.join(dir, 'hub.sqlite');
  let clock = Date.parse('2026-11-29T18:20:00Z');
  let lookups = 0;
  let writes = 0;
  const now = () => clock;
  const messages = new Map();
  const threads = new Map();
  const calls = [];
  const getLead = (id) => {
    const leads = openLeads(dbPath);
    try { return leads.get(id); } finally { leads.close(); }
  };
  function record(type, draft) {
    const id = `message-${calls.length + 1}`;
    const threadId = draft.original?.threadId ?? `thread-${id}`;
    const message = { id, threadId, from: { email: ACCOUNT }, subject: draft.original?.subject ?? draft.subject, text: draft.body };
    messages.set(id, message);
    threads.set(threadId, [...(threads.get(threadId) ?? []), message]);
    calls.push({ type, draft });
    return { id, threadId };
  }
  const gmail = {
    getMessage: async (id) => messages.get(id),
    getThread: async (id) => threads.get(id) ?? [],
    sendNew: async (draft) => record('new', draft),
    sendReply: async (draft) => record('reply', draft),
  };
  const openLeadStore = () => openLeads(dbPath, { now });
  const openBox = () => openInbox(dbPath);
  const openChangeLog = () => openLedger(dbPath);
  const settings = normalizeProfile({
    timeZone: 'Asia/Kolkata', mail: { accounts: [{ address: ACCOUNT, signature: 'Harsh\nStudio' }] },
    coldMail: { account: ACCOUNT, area: 'Mumbai', perDay, autoSend, contactUrl: CONTACT, followUpDays: days },
  });
  const shared = {
    openLeads: openLeadStore, gmailFor: () => gmail, google: { connected: () => true, secrets: () => ['example-refresh-secret'] },
    profile: () => settings, now,
  };
  const send = createColdEmailSender({ ...shared, openLedger: openChangeLog });
  const reviewerFor = (inbox) => createInboxReviewer({ inbox, senders: { 'cold-email': send } });
  const callList = path.join(dir, 'call-list.csv');
  const job = createColdMailJob({
    ...shared, openInbox: openBox, reviewerFor, callListFile: callList,
    findLeads: async () => { lookups++; return found; },
    screen: () => async () => null,
    engine: { write: async () => { writes++; return write ?? { subject: 'A note for your café', body: 'Could fewer missed calls help your café?' }; } },
  });
  const inbox = openBox();
  const ledger = openChangeLog();
  t.after(async () => {
    inbox.close();
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    inbox, ledger, getLead, calls, gmail, send, callList, settings,
    lookups: () => lookups, writes: () => writes,
    advance: (ms) => { clock += ms; },
    run: () => job.run(context), approve: (id) => reviewerFor(inbox).approve(id),
    reply: (id, email, text) => {
      const { threadId } = getLead(id);
      threads.get(threadId).push({ from: { email }, text });
    },
  };
}

test('first send uses Gmail once through the inbox, records the IDs and writes the call list', async (t) => {
  const app = await setup(t, { found: [lead(1), lead(2, '', '+91 12345 67890')] });
  await app.run();
  await app.run();
  const [item] = app.inbox.list();
  assert.equal(app.lookups(), 1);
  assert.equal(app.writes(), 1);
  assert.equal(item.state, 'sent');
  assert.equal(app.calls.length, 1);
  assert.equal(app.calls[0].type, 'new');
  assert.ok(app.calls[0].draft.body.endsWith(`Harsh\nStudio\nTell us about your business: ${CONTACT}\n${STOP_LINE}`));
  const saved = app.getLead(lead(1).id);
  assert.deepEqual([saved.step, saved.threadId, saved.lastMessageId], [1, 'thread-message-1', 'message-1']);
  assert.ok(app.ledger.list().some((change) => change.target === 'gmail-send' && change.field === 'cold-email' && change.state === 'applied'));
  assert.match(await readFile(app.callList, 'utf8'), /^\uFEFFname,type,phone,address,instagram,openstreetmap\r\n"Business 2",/);
});

test('unexpected links are held and stored secrets never enter the inbox', async (t) => {
  for (const [body, sensitive] of [['Visit https://random.example/sale', false], ['example-refresh-secret', true]]) {
    const app = await setup(t, { write: { subject: 'Hello', body } });
    await app.run();
    const [item] = app.inbox.list();
    assert.equal(item.state, 'awaiting');
    assert.match(item.meta.why, sensitive ? /stored keys/ : /contains a link/);
    assert.equal(item.body.includes(body), !sensitive);
    assert.equal(app.calls.length, 0);
    assert.equal((await app.approve(item.id)).item.state, 'failed');
    assert.equal(app.calls.length, 0);
  }
});

test('with autoSend off a draft waits and explicit approval restores a removed footer', async (t) => {
  const app = await setup(t, { autoSend: false });
  await app.run();
  await app.run();
  const [item] = app.inbox.list();
  assert.equal(item.state, 'awaiting');
  assert.equal(app.writes(), 1);
  assert.equal(app.calls.length, 0);
  app.inbox.edit(item.id, 'A short introduction.');
  assert.equal((await app.approve(item.id)).item.state, 'sent');
  assert.ok(app.calls[0].draft.body.endsWith(STOP_LINE));
});

test('a due follow-up uses the last message in the thread and increments the step', async (t) => {
  const app = await setup(t);
  await app.run();
  app.advance(3 * 86_400_000);
  await app.run();
  assert.deepEqual(app.calls.map((call) => call.type), ['new', 'reply']);
  assert.equal(app.calls[1].draft.original.id, 'message-1');
  assert.equal(app.calls[1].draft.original.threadId, 'thread-message-1');
  assert.equal(app.getLead(lead(1).id).step, 2);
});

test('an ordinary reply, opt-out or bounce stops the sequence', async (t) => {
  for (const [from, text, state] of [
    [lead(1).email, `Sounds good!\n\nOn Monday, Studio wrote:\n> ${STOP_LINE}`, 'replied'],
    [lead(1).email, 'Stop, please.', 'optout'],
    [lead(1).email, 'Unsubscribe', 'optout'],
    ['mailer-daemon@googlemail.com', 'Delivery failed', 'bounced'],
  ]) {
    const app = await setup(t);
    await app.run();
    app.reply(lead(1).id, from, text);
    app.advance(3 * 86_400_000);
    await app.run();
    assert.equal(app.getLead(lead(1).id).state, state);
    assert.equal(app.calls.length, 1);
    await assert.rejects(app.send({
      meta: { account: ACCOUNT, to: lead(1).email, leadId: lead(1).id, step: 1, subject: '' }, body: 'A follow-up',
    }), /no longer eligible/);
  }
});

test('approval checks for an opt-out received after the follow-up was drafted', async (t) => {
  const app = await setup(t);
  await app.run();
  app.settings.coldMail.autoSend = false;
  app.advance(3 * 86_400_000);
  await app.run();
  const [item] = app.inbox.list();
  assert.equal(item.meta.step, 1);
  app.reply(lead(1).id, lead(1).email, 'Please unsubscribe me');
  assert.equal((await app.approve(item.id)).item.state, 'failed');
  assert.equal(app.getLead(lead(1).id).state, 'optout');
  assert.equal(app.calls.length, 1);
});

test('the daily cap covers first emails and follow-ups, and shared addresses get one sequence', async (t) => {
  const app = await setup(t, { days: [0], perDay: 2, found: [lead(1), lead(2, lead(1).email), lead(3), lead(4)] });
  await app.run();
  await app.run();
  assert.deepEqual(app.calls.map((call) => [call.type, call.draft.to]), [['new', lead(1).email], ['new', lead(3).email]]);
  app.advance(10 * 60_000); // Midnight in the profile time zone.
  await app.run();
  assert.deepEqual(app.calls.slice(2).map((call) => call.type), ['reply', 'reply']);
  await app.run();
  assert.equal(app.calls.length, 4);
});

test('overlapping manual approvals cannot exceed the same daily cap', async (t) => {
  const app = await setup(t, { autoSend: false, perDay: 2, found: [lead(1), lead(2)] });
  await app.run();
  app.settings.coldMail.perDay = 1;
  const results = await Promise.all(app.inbox.list().map(({ id }) => app.approve(id)));
  assert.deepEqual(results.map(({ item }) => item.state).sort(), ['failed', 'sent']);
  assert.equal(app.calls.length, 1);
});

test('the mail hub registers cold mail and checks the specific sending account', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loom-cold-mail-wiring-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'google.json'), JSON.stringify({ accounts: { [ACCOUNT]: { refreshToken: 'fake' } } }));
  const hub = createMailParts({ dataDir: dir, database: 'hub.sqlite', fetch: async () => assert.fail('Unexpected network request') });
  const automation = { id: 'cold-mail', needsConnection: 'google' };
  const profile = { mail: { accounts: [{ address: ACCOUNT }] }, coldMail: { account: 'other@example.com' } };
  assert.equal(typeof hub.jobs['cold-mail'].run, 'function');
  assert.equal(typeof hub.senders['cold-email'], 'function');
  assert.equal(hub.isReady(automation, profile), false);
  assert.equal(hub.isReady({ id: 'mail-desk', needsConnection: 'google' }, profile), true);
  profile.coldMail.account = ACCOUNT;
  assert.equal(hub.isReady(automation, profile), true);
});

test('a retryable Overpass failure does not lock out the same day’s retry, and delta reply checks skip quiet threads', async (t) => {
  let failLookup = true;
  let threadReads = 0;
  const app = await setup(t, { found: [lead(1)] });
  const originalGetThread = app.gmail.getThread;
  app.gmail.getThread = async (id) => { threadReads++; return originalGetThread(id); };
  app.gmail.listInboundThreads = async () => new Set();

  const dir = await mkdtemp(path.join(os.tmpdir(), 'loom-cold-retry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'hub.sqlite');
  let tries = 0;
  const retryJob = createColdMailJob({
    openLeads: () => openLeads(dbPath),
    findLeads: async () => { tries++; if (failLookup) throw new Error('Overpass 504'); return [lead(9)]; },
    gmailFor: () => app.gmail,
    google: { connected: () => true, secrets: () => [] },
    engine: { write: async () => ({ subject: 'Hi Business 9', body: 'Hello there.' }) },
    openInbox: () => openInbox(dbPath),
    reviewerFor: (inbox) => createInboxReviewer({ inbox, senders: { 'cold-email': async () => ({ summary: 'Sent.' }) } }),
    callListFile: path.join(dir, 'call-list.csv'),
    profile: () => app.settings,
    screen: () => async () => null,
  });
  await assert.rejects(retryJob.run(context), /Overpass 504/);
  failLookup = false;
  await retryJob.run(context);
  assert.equal(tries, 2, 'failed lookup did not mark the day complete');

  await app.run(); // First send + records initial lastReplyCheckMs watermark.
  threadReads = 0;
  app.advance(60_000);
  await app.run(); // Second run uses listInboundThreads (empty set) -> 0 getThread calls!
  assert.equal(threadReads, 0, 'quiet threads are not fetched individually');
});

test('one unreadable thread does not stop the run, and its reply check is not skipped next time', async (t) => {
  const app = await setup(t, { found: [lead(1), lead(2)] });
  await app.run();
  const original = app.gmail.getThread;
  const broken = app.getLead(lead(1).id).threadId;
  let failing = true;
  app.gmail.getThread = async (id, options) => {
    if (failing && id === broken) throw new Error('Gmail 500');
    return original(id, options);
  };
  app.gmail.listInboundThreads = async () => new Set([broken, app.getLead(lead(2).id).threadId]);
  const watermark = () => { const leads = openLeads(path.join(path.dirname(app.callList), 'hub.sqlite')); try { return leads.meta('lastReplyCheckMs'); } finally { leads.close(); } };
  await app.run(); // records the first watermark
  const before = watermark();
  app.reply(lead(1).id, lead(1).email, 'Stop emailing me please.');
  app.advance(60_000);
  await app.run();
  assert.equal(watermark(), before, 'the check time stays put while a thread could not be read');
  failing = false;
  app.advance(60_000);
  await app.run();
  assert.equal(app.getLead(lead(1).id).state, 'optout');
  assert.notEqual(watermark(), before);
});

test('a bounced lead with a phone number moves to the call list', async (t) => {
  const app = await setup(t, { found: [lead(1, undefined, '+91 98765 43210')] });
  await app.run();
  app.reply(lead(1).id, 'mailer-daemon@googlemail.com', 'Address not found');
  app.advance(3 * 86_400_000);
  await app.run();
  assert.equal(app.getLead(lead(1).id).state, 'call');
  assert.equal(app.calls.length, 1, 'no follow-up to a dead address');
  assert.match(await readFile(app.callList, 'utf8'), /"Business 1"/);
});
