import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createInboxReviewer, openInbox } from '../src/inbox.mjs';
import { createQueue } from '../src/queue.mjs';
import { createServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';

async function tempDir(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'automation-hub-inbox-'));
  try { return await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

const email = (key, extra = {}) => ({
  jobId: 'mail-drafts', runId: 'run-1', kind: 'email', key, title: `Reply to ${key}`,
  meta: { to: `${key}@example.com`, subject: 'Re: your site' }, body: 'Hi,\n\nThanks for writing.', ...extra,
});

test('adds an item once per job and key, and lists waiting items first', async () => {
  await tempDir(async (dir) => {
    const inbox = openInbox(path.join(dir, 'hub.sqlite'));
    try {
      const first = inbox.add(email('anna'));
      assert.equal(first.state, 'awaiting');
      assert.deepEqual(first.meta, { to: 'anna@example.com', subject: 'Re: your site' });
      assert.equal(inbox.add(email('anna', { body: 'changed' })).id, first.id, 'the same key is not added twice');
      const second = inbox.add(email('ben'));
      inbox.discard(first.id);
      assert.deepEqual(inbox.list().map((item) => item.id), [second.id, first.id]);
      assert.equal(inbox.waitingCount(), 1);
      assert.throws(() => inbox.add(email('')), RangeError);
    } finally { inbox.close(); }
  });
});

test('keeps only plain meta values and strips control characters', async () => {
  await tempDir(async (dir) => {
    const inbox = openInbox(path.join(dir, 'hub.sqlite'));
    try {
      const item = inbox.add(email('cara', { title: 'Line\nbreak', meta: { to: 'a@b.c', nested: { x: 1 }, 'bad key': 'x', flag: true }, body: 'ok\u0000text' }));
      assert.equal(item.title, 'Line break');
      assert.deepEqual(item.meta, { to: 'a@b.c', flag: true });
      assert.equal(item.body, 'ok text');
    } finally { inbox.close(); }
  });
});

test('approve sends once through the kind’s sender and records the result', async () => {
  await tempDir(async (dir) => {
    const inbox = openInbox(path.join(dir, 'hub.sqlite'));
    const sent = [];
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const reviewer = createInboxReviewer({ inbox, senders: { email: async (item) => { sent.push(item); await gate; return { summary: 'Sent to anna@example.com.' }; } } });
    try {
      const item = inbox.add(email('anna'));
      reviewer.edit(item.id, 'Hi Anna,\n\nEdited before sending.');
      const first = reviewer.approve(item.id);
      await assert.rejects(reviewer.approve(item.id), { code: 'ALREADY_DECIDED' }, 'a second click while sending is refused');
      release();
      const outcome = await first;
      assert.equal(outcome.item.state, 'sent');
      assert.equal(outcome.summary, 'Sent to anna@example.com.');
      assert.equal(sent.length, 1);
      assert.equal(sent[0].body, 'Hi Anna,\n\nEdited before sending.');
      assert.deepEqual(sent[0].meta, { to: 'anna@example.com', subject: 'Re: your site' });
      await assert.rejects(reviewer.approve(item.id), { code: 'ALREADY_DECIDED' });
      assert.throws(() => reviewer.edit(item.id, 'too late'), { code: 'NOT_WAITING' });
      assert.throws(() => reviewer.discard(item.id), { code: 'ALREADY_DECIDED' });
    } finally { inbox.close(); }
  });
});

test('an item with no sender keeps waiting, and a failed send is not retried', async () => {
  await tempDir(async (dir) => {
    const inbox = openInbox(path.join(dir, 'hub.sqlite'));
    let calls = 0;
    const reviewer = createInboxReviewer({ inbox, senders: { email: async () => { calls++; throw new Error('Gmail said no'); } } });
    try {
      const post = inbox.add({ ...email('reel'), kind: 'reel' });
      await assert.rejects(reviewer.approve(post.id), { code: 'NO_SENDER' });
      assert.equal(inbox.get(post.id).state, 'awaiting');
      const mail = inbox.add(email('dan'));
      const outcome = await reviewer.approve(mail.id);
      assert.equal(outcome.item.state, 'failed');
      assert.match(outcome.summary, /^Not sent: Gmail said no/);
      await assert.rejects(reviewer.approve(mail.id), { code: 'ALREADY_DECIDED' });
      assert.equal(calls, 1);
      await assert.rejects(reviewer.approve(9999), { code: 'NOT_FOUND' });
    } finally { inbox.close(); }
  });
});

test('another handle opened mid-send leaves the send alone', async () => {
  await tempDir(async (dir) => {
    const dbPath = path.join(dir, 'hub.sqlite');
    const hub = openInbox(dbPath);
    const item = hub.add(email('hal'));
    assert.equal(hub.claim(item.id), true);
    const other = openInbox(dbPath);
    try {
      assert.equal(other.get(item.id).state, 'sending', 'opening a second handle changes nothing');
      assert.equal(hub.markSent(item.id, 'Sent.'), true);
      assert.equal(other.get(item.id).state, 'sent');
    } finally { other.close(); hub.close(); }
  });
});

test('an item left mid-send by a stopped hub is marked failed at the next start, never sent again', async () => {
  await tempDir(async (dir) => {
    const dbPath = path.join(dir, 'hub.sqlite');
    const before = openInbox(dbPath);
    const item = before.add(email('eve'));
    assert.equal(before.claim(item.id), true);
    assert.equal(before.claim(item.id), false, 'only one claim wins');
    before.close();
    const after = openInbox(dbPath);
    try {
      assert.equal(after.get(item.id).state, 'sending', 'opening alone recovers nothing');
      assert.equal(after.recoverInterrupted(), 1);
      const reopened = after.get(item.id);
      assert.equal(reopened.state, 'failed');
      assert.match(reopened.note, /Check whether it went out/);
    } finally { after.close(); }
  });
});

test('inbox routes list, edit, approve and discard, and refuse other origins', async () => {
  await tempDir(async (dir) => {
    const dbPath = path.join(dir, 'hub.sqlite');
    const store = openStore(dbPath);
    const inbox = openInbox(dbPath);
    const inboxReviewer = createInboxReviewer({ inbox, senders: { email: async () => ({ summary: 'Sent.' }) } });
    const queue = createQueue({ store, jobs: {} });
    const app = await createServer({ store, queue, port: 0, hub: { jobIds: [], inbox, inboxReviewer } });
    const base = `http://127.0.0.1:${app.address.port}`;
    const post = (route, body, headers = {}) => fetch(`${base}${route}`, {
      method: 'POST', headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    try {
      const one = inbox.add(email('fay'));
      const two = inbox.add(email('gus'));
      const listed = await (await fetch(`${base}/api/inbox`)).json();
      assert.equal(listed.waiting, 2);
      assert.deepEqual(listed.items.map((item) => item.id), [one.id, two.id]);

      assert.equal((await post(`/api/inbox/${one.id}/approve`, undefined, { Origin: 'http://evil.example' })).status, 403);
      assert.equal((await post(`/api/inbox/${one.id}/edit`, { body: 42 })).status, 400);
      const longText = 'x'.repeat(10_000);
      const edited = await (await post(`/api/inbox/${one.id}/edit`, { body: longText })).json();
      assert.equal(edited.item.body, longText, 'an edit can be longer than other request bodies');
      assert.equal((await post(`/api/inbox/${one.id}/edit`, { body: 'y'.repeat(70_000) })).status, 413);

      const approved = await (await post(`/api/inbox/${one.id}/approve`)).json();
      assert.equal(approved.item.state, 'sent');
      const again = await post(`/api/inbox/${one.id}/approve`);
      assert.equal(again.status, 409);
      assert.equal((await again.json()).error.code, 'ALREADY_DECIDED');

      assert.equal((await (await post(`/api/inbox/${two.id}/discard`)).json()).item.state, 'discarded');
      assert.equal((await post('/api/inbox/12345/discard')).status, 404);
      assert.equal((await fetch(`${base}/api/inbox/${two.id}/approve`)).status, 405);
      assert.equal((await fetch(`${base}/inbox.js`)).status, 200);
    } finally {
      queue.destroy();
      await app.close();
      inbox.close();
      store.close();
    }
  });
});
