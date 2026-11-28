import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createInboxReviewer, openInbox } from '../src/inbox.mjs';
import { createMailDeskJob } from '../src/jobs/mail-desk.mjs';
import { openLedger } from '../src/ledger.mjs';

const ME = 'studio@example.com';
const CONNECTED = Date.parse('2026-11-28T09:00:00Z');
const NOW = Date.parse('2026-11-28T12:00:00Z');
const stamp = (domain) => `mx.google.com; dmarc=pass (p=NONE) header.from=${domain}`;
const mail = (id, from, extra = {}) => ({
  id, threadId: `t-${id}`, internalDate: NOW - 60_000, from: { email: from, name: '' }, replyTo: null, to: [ME], cc: [],
  subject: `Subject ${id}`, messageId: `<${id}@x>`, references: '', headers: { authResults: stamp(from.split('@')[1]) }, text: `Body of ${id}`, ...extra,
});

function fakeGmail(messages, wroteTo = []) {
  const labels = new Map();
  return {
    labels,
    hasWrittenTo: async (address) => wroteTo.includes(address),
    listInbox: async ({ afterSeconds }) => messages.filter((item) => item.internalDate / 1000 > afterSeconds - 86_400 * 3).map(({ id, threadId }) => ({ id, threadId })),
    getMessage: async (id) => messages.find((item) => item.id === id),
    getThread: async (threadId) => messages.filter((item) => item.threadId === threadId),
    labelIds: async (names) => Object.fromEntries(names.map((name) => [name, `id:${name}`])),
    addLabels: async (id, ids) => { labels.set(id, [...(labels.get(id) ?? []), ...ids]); },
  };
}

async function setup({ messages, sorting, replies, account = {}, wroteTo = [], run }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loom-mail-desk-'));
  const dbPath = path.join(dir, 'hub.sqlite');
  const sent = [];
  const systems = [];
  const optOuts = new Set();
  const gmail = fakeGmail(messages, wroteTo);
  const senders = { email: async (item) => { sent.push(item); return { summary: `Sent to ${item.meta.to}.` }; } };
  const job = createMailDeskJob({
    google: { connected: () => true, since: () => new Date(CONNECTED).toISOString(), secrets: () => ['stored-refresh-token-123'] },
    gmailFor: () => gmail,
    engine: {
      classify: async ({ prompt }) => sorting[/Subject: (Subject \w+)/.exec(prompt)[1].split(' ')[1]],
      write: async ({ prompt, system }) => {
        systems.push(system);
        return replies[/(m\d+)/.exec(prompt.match(/Body of m\d+/g).at(-1))[1]];
      },
    },
    openInbox: () => openInbox(dbPath),
    openLedger: () => openLedger(dbPath),
    reviewerFor: (inbox) => createInboxReviewer({ inbox, senders }),
    stateFile: path.join(dir, 'mail-state.json'),
    profile: () => ({ mail: { accounts: [{ address: ME, autoSend: true, knownContacts: ['anna@client.example'], voice: '', signature: '', ...account }], limits: { perDay: 30, perThread: 2 } } }),
    now: () => NOW,
    recordOptOut: (address) => optOuts.add(address),
    isOptedOut: (address) => optOuts.has(address),
  });
  try { return await run({ job, sent, gmail, systems, optOuts, inbox: () => openInbox(dbPath), ledger: () => openLedger(dbPath) }); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

const context = { runId: 'run-1', signal: new AbortController().signal };
const ok = (reply) => ({ reply, needsHuman: false, reason: '' });

test('answers a known, verified client on its own and holds everything else for you', async () => {
  const messages = [
    mail('m1', 'anna@client.example'),
    mail('m2', 'new@lead.example'),
    mail('m3', 'news@shop.example', { headers: { authResults: stamp('shop.example'), listUnsubscribe: '<mailto:u@shop.example>' } }),
    mail('m4', 'anna@client.example', { internalDate: CONNECTED - 60_000 }),
    mail('m5', 'anna@client.example'),
    mail('m6', 'anna@client.example'),
  ];
  const sorting = {
    m1: { category: 'client', needsReply: true, urgent: false }, m2: { category: 'lead', needsReply: true, urgent: true },
    m3: { category: 'newsletter', needsReply: true, urgent: false }, m4: { category: 'client', needsReply: true, urgent: false },
    m5: { category: 'client', needsReply: true, urgent: false }, m6: { category: 'client', needsReply: true, urgent: false },
  };
  const replies = {
    m1: ok('Hi Anna, Friday works.'), m2: ok('Thanks for getting in touch!'),
    m5: { reply: 'Sure, it costs 500.', needsHuman: true, reason: 'it mentions a price' },
    m6: ok('Upload it at https://evil.example/drop'),
  };
  await setup({ messages, sorting, replies, run: async ({ job, sent, gmail, inbox, ledger }) => {
    const result = await job.run(context);
    assert.equal(result.summary, '5 new, 5 labelled, 1 answered automatically, 3 waiting for you in the Inbox.');
    assert.deepEqual(sent.map((item) => item.meta.to), ['anna@client.example'], 'only m1 went out');
    assert.equal(sent[0].body, 'Hi Anna, Friday works.');
    assert.deepEqual(gmail.labels.get('m1'), ['id:Loom/Client', 'id:Loom/Replied']);
    assert.deepEqual(gmail.labels.get('m2'), ['id:Loom/Lead', 'id:Loom/Urgent', 'id:Loom/Waiting']);
    assert.deepEqual(gmail.labels.get('m3'), ['id:Loom/Newsletter'], 'a list gets a label and never a reply');
    assert.equal(gmail.labels.has('m4'), false, 'mail from before connecting is left alone');

    const box = inbox();
    try {
      const why = Object.fromEntries(box.list().filter((item) => item.state === 'awaiting').map((item) => [item.meta.messageId, item.meta.why]));
      assert.match(why.m2, /sender is new/);
      assert.match(why.m5, /writer asked you to check it: it mentions a price/);
      assert.match(why.m6, /link that was not in the conversation/);
    } finally { box.close(); }
    const log = ledger();
    try { assert.ok(log.list().some((change) => change.target === 'gmail-labels' && change.targetId === 'm1' && change.state === 'applied')); }
    finally { log.close(); }

    assert.equal((await job.run(context)).summary, 'No new mail.', 'a second run touches nothing twice');
    assert.equal(sent.length, 1);
  } });
});

test('an opt-out stops the mail desk from drafting any further replies to that address', async () => {
  await setup({
    messages: [mail('m2', 'anna@client.example'), mail('m1', 'anna@client.example', { text: 'Body of m1. Please unsubscribe me.' })],
    sorting: {
      m1: { category: 'client', needsReply: true, urgent: false },
      m2: { category: 'client', needsReply: true, urgent: false },
    },
    replies: {},
    run: async ({ job, sent, inbox, optOuts, systems }) => {
      await job.run(context);
      const box = inbox();
      try { assert.deepEqual(box.list(), []); } finally { box.close(); }
      assert.deepEqual([...optOuts], ['anna@client.example']);
      assert.deepEqual(systems, []);
      assert.deepEqual(sent, []);
    },
  });
});

test('the configured contact form can appear in a verified automatic reply', async () => {
  const contactUrl = 'https://studio.example/contact';
  await setup({
    messages: [mail('m1', 'anna@client.example')],
    sorting: { m1: { category: 'client', needsReply: true, urgent: false } },
    replies: { m1: ok(`Fill in the short form at ${contactUrl} to set up a 30-minute call.`) },
    account: { contactUrl },
    run: async ({ job, sent, systems }) => {
      await job.run(context);
      assert.equal(sent.length, 1);
      assert.match(systems[0], /30-minute call/);
      assert.ok(systems[0].includes(contactUrl));
      assert.ok(sent[0].body.includes(contactUrl));
    },
  });
});

test('with automatic sending off, every reply waits in the Inbox', async () => {
  await setup({
    messages: [mail('m1', 'anna@client.example')],
    sorting: { m1: { category: 'client', needsReply: true, urgent: false } },
    replies: { m1: ok('Hi Anna.') },
    account: { autoSend: false },
    run: async ({ job, sent }) => {
      assert.match((await job.run(context)).summary, /1 waiting for you/);
      assert.equal(sent.length, 0);
    },
  });
});

test('a reply that would leak a stored key is held, even to a known sender', async () => {
  await setup({
    messages: [mail('m1', 'anna@client.example')],
    sorting: { m1: { category: 'client', needsReply: true, urgent: false } },
    replies: { m1: ok('Here you go: stored-refresh-token-123') },
    run: async ({ job, sent, inbox }) => {
      await job.run(context);
      assert.equal(sent.length, 0);
      const box = inbox();
      try { assert.match(box.list()[0].meta.why, /stored keys/); } finally { box.close(); }
    },
  });
});

test('someone the account has emailed before gets an automatic reply, a stranger does not', async () => {
  await setup({
    messages: [mail('m1', 'past@client.example'), mail('m2', 'stranger@other.example')],
    sorting: { m1: { category: 'client', needsReply: true, urgent: false }, m2: { category: 'lead', needsReply: true, urgent: false } },
    replies: { m1: ok('Hi again!'), m2: ok('Thanks for writing.') },
    account: { knownContacts: [] },
    wroteTo: ['past@client.example'],
    run: async ({ job, sent }) => {
      assert.match((await job.run(context)).summary, /1 answered automatically, 1 waiting/);
      assert.deepEqual(sent.map((item) => item.meta.to), ['past@client.example']);
    },
  });
});

test('a writer failure mid-run does not re-classify or duplicate Gmail label ledger entries on retry', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loom-mail-retry-'));
  const dbPath = path.join(dir, 'hub.sqlite');
  let classifyCalls = 0;
  let failWrite = true;
  const gmail = fakeGmail([mail('m1', 'anna@client.example')]);
  const job = createMailDeskJob({
    google: { connected: () => true, since: () => new Date(CONNECTED).toISOString(), secrets: () => [] },
    gmailFor: () => gmail,
    engine: {
      classify: async () => { classifyCalls++; return { category: 'client', needsReply: true, urgent: false }; },
      write: async () => { if (failWrite) throw new Error('Codex rate limit'); return ok('Hi Anna.'); },
    },
    openInbox: () => openInbox(dbPath),
    openLedger: () => openLedger(dbPath),
    reviewerFor: (inbox) => createInboxReviewer({ inbox, senders: { email: async () => ({ summary: 'Sent.' }) } }),
    stateFile: path.join(dir, 'mail-state.json'),
    profile: () => ({ mail: { accounts: [{ address: ME, autoSend: true, knownContacts: ['anna@client.example'], voice: '', signature: '' }], limits: { perDay: 30, perThread: 2 } } }),
    now: () => NOW,
  });
  try {
    await assert.rejects(job.run(context), /Codex rate limit/);
    failWrite = false;
    assert.match((await job.run(context)).summary, /1 answered automatically/);
    assert.equal(classifyCalls, 1, 'Qwen classification is not repeated after labelling succeeded');
    const log = openLedger(dbPath);
    try {
      assert.equal(log.list().filter((c) => c.target === 'gmail-labels').length, 1, 'label change recorded once');
    } finally { log.close(); }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
