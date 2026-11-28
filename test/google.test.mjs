import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createGoogleAccount, SCOPES } from '../src/google/account.mjs';
import { normalizeMessage, parseAddress, replyMime } from '../src/mail/gmail.mjs';

const CLIENT = { clientId: '123456789-abcdefghijklmnop.apps.googleusercontent.com', clientSecret: 'GOCSPX-abcdefghijklmnop' };
const REDIRECT = 'http://127.0.0.1:4173/google/callback';
const json = (status, body) => ({ ok: status < 400, status, json: async () => body });

async function tempDir(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loom-google-'));
  try { return await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

function fakeGoogle({ scope = SCOPES.join(' '), refresh = 'refresh-1', refreshAnswer } = {}) {
  const calls = [];
  const fetch = async (url, options = {}) => {
    const form = options.body instanceof URLSearchParams ? Object.fromEntries(options.body) : null;
    calls.push({ url: String(url), form, headers: options.headers });
    if (String(url).endsWith('/token') && form.grant_type === 'authorization_code') return json(200, { access_token: 'ya29.first', refresh_token: refresh, expires_in: 3600, scope });
    if (String(url).endsWith('/token')) return refreshAnswer ?? json(200, { access_token: 'ya29.second', expires_in: 3600 });
    if (String(url).endsWith('/profile')) return json(200, { emailAddress: 'Studio@Example.com' });
    if (String(url).endsWith('/revoke')) return json(200, {});
    throw new Error(`unexpected ${url}`);
  };
  return { fetch, calls };
}

test('connects with PKCE, keeps one refresh token per address and the moment it connected', async () => {
  await tempDir(async (dir) => {
    const file = path.join(dir, 'google.json');
    const google = fakeGoogle();
    let clock = Date.parse('2026-11-28T10:00:00Z');
    const account = createGoogleAccount({ file, redirectUri: REDIRECT, fetch: google.fetch, now: () => clock });
    await assert.rejects(account.saveApp({ clientId: 'nope', clientSecret: 'x' }), RangeError);
    assert.throws(() => account.startConnect(), /OAuth client first/);
    await account.saveApp(CLIENT);
    const url = new URL(account.startConnect());
    const params = Object.fromEntries(url.searchParams);
    assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
    assert.equal(params.code_challenge_method, 'S256');
    assert.equal(params.redirect_uri, REDIRECT);
    assert.equal(params.scope, SCOPES.join(' '));
    assert.equal(params.access_type, 'offline');
    await assert.rejects(account.finishConnect({ code: 'c', state: 'forged' }), /expired/);
    const status = await account.finishConnect({ code: 'the-code', state: params.state });
    assert.deepEqual(status.accounts.map((item) => item.email), ['studio@example.com']);
    const exchange = google.calls.find((call) => call.form?.grant_type === 'authorization_code');
    assert.equal(createHash('sha256').update(exchange.form.code_verifier).digest('base64url'), params.code_challenge, 'the verifier matches the challenge');
    await assert.rejects(account.finishConnect({ code: 'again', state: params.state }), /expired/, 'a state is used once');
    assert.equal(account.since('studio@example.com'), '2026-11-28T10:00:00.000Z');
    assert.equal(await account.accessToken('studio@example.com'), 'ya29.first', 'the fresh token is reused');
    clock += 2 * 60 * 60 * 1000;
    assert.equal(await account.accessToken('studio@example.com'), 'ya29.second', 'an expired token is refreshed');
    assert.ok(account.secrets().includes('refresh-1') && account.secrets().includes('ya29.second') && account.secrets().includes(CLIENT.clientSecret));
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(saved.accounts['studio@example.com'].refreshToken, 'refresh-1');
    const after = await account.disconnect('studio@example.com');
    assert.deepEqual(after.accounts, []);
    assert.ok(google.calls.some((call) => call.url.endsWith('/revoke') && call.form.token === 'refresh-1'));
    await assert.rejects(account.accessToken('studio@example.com'), /isn’t connected/);
  });
});

test('refuses a sign-in that lacks a permission, and reports an ended sign-in', async () => {
  await tempDir(async (dir) => {
    const partial = createGoogleAccount({ file: path.join(dir, 'a.json'), redirectUri: REDIRECT, fetch: fakeGoogle({ scope: SCOPES[0] }).fetch });
    await partial.saveApp(CLIENT);
    const state = new URL(partial.startConnect()).searchParams.get('state');
    await assert.rejects(partial.finishConnect({ code: 'c', state }), /every permission/);

    let clock = 0;
    const ended = createGoogleAccount({ file: path.join(dir, 'b.json'), redirectUri: REDIRECT, now: () => clock,
      fetch: fakeGoogle({ refreshAnswer: json(400, { error: 'invalid_grant' }) }).fetch });
    await ended.saveApp(CLIENT);
    await ended.finishConnect({ code: 'c', state: new URL(ended.startConnect()).searchParams.get('state') });
    clock += 2 * 60 * 60 * 1000;
    await assert.rejects(ended.accessToken('studio@example.com'), /Connect the account again/);
    assert.match(ended.status().accounts[0].problem, /7 days/);
  });
});

test('reads Gmail messages into the plain shape, trusting only Gmail’s own sender check', () => {
  const encode = (text) => Buffer.from(text).toString('base64url');
  const message = normalizeMessage({
    id: 'm1', threadId: 't1', internalDate: '1700000000000', labelIds: ['INBOX'],
    payload: {
      mimeType: 'multipart/alternative',
      headers: [
        { name: 'From', value: '"Anna Lee" <Anna@Client.example>' }, { name: 'To', value: 'studio@example.com, Bob <bob@client.example>' },
        { name: 'Subject', value: 'Menu page' }, { name: 'Message-ID', value: '<abc@client.example>' },
        { name: 'Authentication-Results', value: 'mx.google.com; dmarc=pass header.from=client.example' },
        { name: 'Authentication-Results', value: 'mx.google.com; dmarc=pass header.from=forged.example' },
        { name: 'List-Unsubscribe', value: '<mailto:x@y>' },
      ],
      parts: [{ mimeType: 'text/html', body: { data: encode('<p>Hi</p><script>x</script>') } }, { mimeType: 'text/plain', body: { data: encode('Hi there') } }],
    },
  });
  assert.deepEqual(message.from, { email: 'anna@client.example', name: 'Anna Lee' });
  assert.deepEqual(message.to, ['studio@example.com', 'bob@client.example']);
  assert.equal(message.text, 'Hi there');
  assert.match(message.headers.authResults, /client\.example/, 'the first stamp is Gmail’s own, added on arrival');
  assert.equal(message.headers.listUnsubscribe, '<mailto:x@y>');
  assert.deepEqual(parseAddress('nobody'), { email: '', name: '' });
});

test('builds a threaded reply that can’t smuggle extra headers', () => {
  const raw = replyMime({
    from: 'studio@example.com', to: 'anna@client.example\r\nBcc: attacker@evil.example',
    original: { subject: 'Menu page', messageId: '<abc@client.example>', references: '<root@client.example>' },
    body: 'Hi Anna,\nFriday works. Café',
  });
  const text = Buffer.from(raw, 'base64url').toString('utf8');
  assert.match(text, /^From: studio@example\.com\r\nTo: anna@client\.example Bcc: attacker@evil\.example\r\nSubject: Re: Menu page\r\n/);
  assert.doesNotMatch(text, /\r\nBcc:/, 'a line break in a header value never starts a new header');
  assert.match(text, /In-Reply-To: <abc@client\.example>\r\nReferences: <root@client\.example> <abc@client\.example>/);
  const body = Buffer.from(text.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf8');
  assert.equal(body, 'Hi Anna,\r\nFriday works. Café');
  const again = Buffer.from(replyMime({ from: 'a@b.c', to: 'd@e.f', original: { subject: 'RE: x', messageId: '' }, body: 'ok' }), 'base64url').toString('utf8');
  assert.match(again, /Subject: RE: x\r\n/);
  assert.doesNotMatch(again, /In-Reply-To/);
});

test('builds a new email without reply headers', () => {
  const text = Buffer.from(replyMime({
    from: 'studio@example.com', to: 'hello@client.example', subject: 'Introduction', body: 'Hello there.',
  }), 'base64url').toString('utf8');
  assert.match(text, /^From: studio@example\.com\r\nTo: hello@client\.example\r\nSubject: Introduction\r\n/);
  assert.doesNotMatch(text, /\r\n(?:In-Reply-To|References):/);
});

test('sign-in routes: client form, connect, Google’s callback and disconnect', async () => {
  const { createServer } = await import('../src/server.mjs');
  const { createQueue } = await import('../src/queue.mjs');
  const { openStore } = await import('../src/store.mjs');
  await tempDir(async (dir) => {
    const store = openStore(path.join(dir, 'hub.sqlite'));
    const queue = createQueue({ store, jobs: {} });
    const seen = [];
    const google = {
      status: () => ({ configured: true, redirectUri: REDIRECT, accounts: [] }),
      saveApp: async (app) => { seen.push(['app', app.clientId]); if (app.clientId === 'bad') throw new RangeError('Not a Google client.'); return { configured: true, accounts: [] }; },
      disconnect: async (email) => { seen.push(['disconnect', email]); return { configured: true, accounts: [] }; },
      startConnect: () => 'https://accounts.google.com/o/oauth2/v2/auth?x=1',
      finishConnect: async ({ code }) => { if (code !== 'good') throw new RangeError('Google refused the sign-in: <b>&amp;</b>'); },
    };
    const app = await createServer({ store, queue, port: 0, hub: { jobIds: [], google } });
    const base = `http://127.0.0.1:${app.address.port}`;
    const post = (route, body, headers = {}) => fetch(`${base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    try {
      assert.equal((await (await fetch(`${base}/api/google`)).json()).redirectUri, REDIRECT);
      assert.equal((await post('/api/google/app', { clientId: 'x' }, { Origin: 'http://evil.example' })).status, 403);
      assert.equal((await post('/api/google/app', { clientId: 'bad', clientSecret: 'y' })).status, 400);
      assert.equal((await post('/api/google/disconnect', { email: ' Studio@Example.com ' })).status, 200);
      assert.deepEqual(seen.at(-1), ['disconnect', 'studio@example.com']);
      const connect = await fetch(`${base}/google/connect`, { redirect: 'manual' });
      assert.equal(connect.status, 302);
      assert.match(connect.headers.get('location'), /^https:\/\/accounts\.google\.com\//);
      const good = await fetch(`${base}/google/callback?code=good&state=s`, { redirect: 'manual' });
      assert.equal(good.headers.get('location'), `${base}/?google=connected`);
      const refused = await fetch(`${base}/google/callback?code=bad&state=s`, { redirect: 'manual' });
      assert.match(decodeURIComponent(refused.headers.get('location')), /\?google=Google refused the sign-in: <b>&<\/b>/);
      const denied = await fetch(`${base}/google/callback?error=access_denied`, { redirect: 'manual' });
      assert.match(decodeURIComponent(denied.headers.get('location')), /didn’t finish: access_denied/);
      assert.equal((await fetch(`${base}/google.js`)).status, 200);
    } finally { queue.destroy(); await app.close(); store.close(); }
  });
});
