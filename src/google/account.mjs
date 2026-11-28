// Google sign-in for the mail jobs: the person's own OAuth "Desktop app" client, a loopback
// sign-in with PKCE, and one refresh token per Gmail address. Everything is kept in
// data/google.json, which only the current Windows user can read; tokens never leave this module
// except as an access token handed to src/mail/gmail.mjs.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { RetryableError } from '../errors.mjs';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const PROFILE_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/profile';
export const SCOPES = ['https://www.googleapis.com/auth/gmail.modify', 'https://www.googleapis.com/auth/gmail.send'];
const STATE_TTL_MS = 10 * 60 * 1000;
const CLIENT_ID = /^[0-9]{6,20}-[a-z0-9]{10,64}\.apps\.googleusercontent\.com$/;
const CLIENT_SECRET = /^[A-Za-z0-9_-]{10,100}$/;
const base64url = (buffer) => buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function createGoogleAccount({ file, redirectUri, fetch: fetchImpl = fetch, now = () => Date.now() }) {
  const pending = new Map(); // state -> { verifier, expires }
  const access = new Map(); // email -> { token, expires }

  function load() {
    try {
      const value = JSON.parse(readFileSync(file, 'utf8'));
      return value && typeof value === 'object' && !Array.isArray(value) ? { accounts: {}, ...value } : { accounts: {} };
    } catch { return { accounts: {} }; }
  }
  async function save(value) {
    const temporary = `${file}.tmp`;
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, file);
  }

  async function post(url, form) {
    let response;
    try { response = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form), signal: AbortSignal.timeout(20_000) }); }
    catch { throw new RetryableError('Couldn’t reach Google. Check the internet connection.'); }
    let body = {};
    try { body = await response.json(); } catch { /* An empty answer is handled below. */ }
    return { response, body };
  }

  function status() {
    const saved = load();
    return {
      configured: Boolean(saved.clientId && saved.clientSecret),
      redirectUri,
      accounts: Object.entries(saved.accounts).map(([email, entry]) => ({
        email, connectedAt: entry.connectedAt ?? null, problem: entry.problem ?? null,
      })),
    };
  }

  async function saveApp({ clientId, clientSecret }) {
    if (!CLIENT_ID.test(clientId ?? '') || !CLIENT_SECRET.test(clientSecret ?? '')) {
      throw new RangeError('That doesn’t look like a Google OAuth client. Copy the Client ID (ending in .apps.googleusercontent.com) and the Client secret from the Desktop app client you made.');
    }
    const saved = load();
    // A different client can't use the old sign-ins, so they go with it.
    await save({ clientId, clientSecret, accounts: saved.clientId === clientId ? saved.accounts : {} });
    access.clear();
    return status();
  }

  function startConnect() {
    const saved = load();
    if (!saved.clientId) throw new RangeError('Add your Google OAuth client first.');
    for (const [key, entry] of pending) if (entry.expires < now()) pending.delete(key);
    const state = randomBytes(24).toString('hex');
    const verifier = base64url(randomBytes(48));
    pending.set(state, { verifier, expires: now() + STATE_TTL_MS });
    const url = new URL(AUTH_URL);
    url.search = new URLSearchParams({
      client_id: saved.clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPES.join(' '),
      state, code_challenge: base64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
      access_type: 'offline', prompt: 'consent',
    }).toString();
    return url.toString();
  }

  // Finishes the sign-in. `since` is the moment the account was connected: the mail jobs never
  // touch mail older than that, so connecting doesn't answer days of old messages.
  async function finishConnect({ code, state }) {
    const entry = pending.get(state);
    pending.delete(state);
    if (!entry || entry.expires < now()) throw new RangeError('This sign-in link expired. Start again from the Accounts page.');
    if (typeof code !== 'string' || !code) throw new RangeError('Google did not return a sign-in code.');
    const saved = load();
    const { response, body } = await post(TOKEN_URL, {
      client_id: saved.clientId, client_secret: saved.clientSecret, code, code_verifier: entry.verifier,
      grant_type: 'authorization_code', redirect_uri: redirectUri,
    });
    if (!response.ok || !body.access_token) throw new RangeError(`Google refused the sign-in: ${String(body.error_description || body.error || response.status).slice(0, 200)}`);
    const granted = String(body.scope ?? '').split(' ');
    if (!SCOPES.every((scope) => granted.includes(scope))) throw new RangeError('Google didn’t grant every permission Loom asked for. Sign in again and tick all the boxes.');
    if (!body.refresh_token) throw new RangeError('Google didn’t return a long-lived sign-in. Remove Loom at myaccount.google.com/permissions, then connect again.');
    const profile = await fetchImpl(PROFILE_URL, { headers: { Authorization: `Bearer ${body.access_token}` }, signal: AbortSignal.timeout(20_000) });
    const email = String((await profile.json().catch(() => ({})))?.emailAddress ?? '').toLowerCase();
    if (!profile.ok || !email) throw new Error('Signed in, but Gmail didn’t say which address this is. Try again.');
    const current = load();
    const stamp = new Date(now()).toISOString();
    current.accounts[email] = { refreshToken: body.refresh_token, connectedAt: stamp, since: stamp, problem: null };
    await save(current);
    access.set(email, { token: body.access_token, expires: now() + (Number(body.expires_in) || 3600) * 1000 - 60_000 });
    return status();
  }

  // A short-lived access token for one address, refreshed when it runs out.
  async function accessToken(email) {
    const cached = access.get(email);
    if (cached && cached.expires > now()) return cached.token;
    const saved = load();
    const entry = saved.accounts[email];
    if (!entry?.refreshToken) throw new RangeError(`${email} isn’t connected. Connect it on the Accounts page.`);
    const { response, body } = await post(TOKEN_URL, {
      client_id: saved.clientId, client_secret: saved.clientSecret, refresh_token: entry.refreshToken, grant_type: 'refresh_token',
    });
    if (response.status >= 500) throw new RetryableError(`Google answered ${response.status}.`);
    if (!response.ok || !body.access_token) {
      const reason = body.error === 'invalid_grant'
        ? 'Google ended this sign-in (it expires after 7 days while the OAuth app is in Testing). Connect the account again.'
        : `Google refused the sign-in: ${String(body.error_description || body.error || response.status).slice(0, 200)}`;
      await reportProblem(email, reason);
      throw new RangeError(reason);
    }
    access.set(email, { token: body.access_token, expires: now() + (Number(body.expires_in) || 3600) * 1000 - 60_000 });
    if (entry.problem) await reportProblem(email, null);
    return body.access_token;
  }

  async function reportProblem(email, message) {
    const saved = load();
    if (!saved.accounts[email]) return;
    saved.accounts[email].problem = message === null ? null : String(message).slice(0, 300);
    await save(saved);
  }

  async function disconnect(email) {
    const saved = load();
    const entry = saved.accounts[email];
    if (!entry) return status();
    // Ask Google to forget the sign-in too; it is removed here whatever Google answers.
    await post(REVOKE_URL, { token: entry.refreshToken }).catch(() => {});
    delete saved.accounts[email];
    access.delete(email);
    await save(saved);
    return status();
  }

  return {
    status, saveApp, startConnect, finishConnect, accessToken, disconnect, reportProblem,
    connected: (email) => Boolean(load().accounts[email]?.refreshToken),
    since: (email) => load().accounts[email]?.since ?? null,
    // Every stored secret, so an outgoing email can be checked never to contain one.
    secrets: () => {
      const saved = load();
      return [saved.clientSecret, ...Object.values(saved.accounts).map((entry) => entry.refreshToken), ...[...access.values()].map((entry) => entry.token)].filter(Boolean);
    },
  };
}
