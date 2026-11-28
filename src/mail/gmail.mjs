// The only code that talks to Gmail. It reads inbox messages and threads into the plain shape
// src/mail/guards.mjs works on, adds Loom's labels, and sends a reply inside its thread.
import { RetryableError } from '../errors.mjs';

const API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const BODY_LIMIT = 20_000;

const header = (headers, name) => headers.find((item) => item.name.toLowerCase() === name.toLowerCase())?.value ?? '';
const decode = (data) => Buffer.from(String(data ?? '').replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

// "Anna Lee <anna@x.com>", "anna@x.com" -> { email, name }
export function parseAddress(value) {
  const text = String(value ?? '').trim();
  const angled = /^(.*?)<([^<>\s]+@[^<>\s]+)>\s*$/.exec(text);
  if (angled) return { email: angled[2].toLowerCase(), name: angled[1].trim().replace(/^"|"$/g, '').trim() };
  const bare = /([^\s<>,;"]+@[^\s<>,;"]+)/.exec(text);
  return bare ? { email: bare[1].toLowerCase(), name: '' } : { email: '', name: '' };
}
const addressList = (value) => String(value ?? '').split(',').map(parseAddress).map((item) => item.email).filter(Boolean);

// The plain-text body: the text/plain part if there is one, else the HTML part with tags removed.
function bodyText(payload) {
  const parts = [];
  const walk = (part) => { if (!part) return; parts.push(part); (part.parts ?? []).forEach(walk); };
  walk(payload);
  const plain = parts.find((part) => part.mimeType === 'text/plain' && part.body?.data);
  if (plain) return decode(plain.body.data).slice(0, BODY_LIMIT);
  const html = parts.find((part) => part.mimeType === 'text/html' && part.body?.data);
  if (!html) return '';
  return decode(html.body.data).replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim().slice(0, BODY_LIMIT);
}

export function normalizeMessage(raw) {
  const headers = raw?.payload?.headers ?? [];
  return {
    id: raw.id,
    threadId: raw.threadId,
    labels: raw.labelIds ?? [],
    internalDate: Number(raw.internalDate) || 0,
    from: parseAddress(header(headers, 'From')),
    replyTo: parseAddress(header(headers, 'Reply-To')).email || null,
    to: addressList(header(headers, 'To')),
    cc: addressList(header(headers, 'Cc')),
    subject: header(headers, 'Subject'),
    messageId: header(headers, 'Message-ID') || header(headers, 'Message-Id'),
    references: header(headers, 'References'),
    headers: {
      autoSubmitted: header(headers, 'Auto-Submitted'),
      listId: header(headers, 'List-Id'),
      listUnsubscribe: header(headers, 'List-Unsubscribe'),
      precedence: header(headers, 'Precedence'),
      // Only Gmail's own stamp counts; a sender can add an Authentication-Results header of their own.
      authResults: headers.filter((item) => item.name.toLowerCase() === 'authentication-results').map((item) => item.value).find((value) => /^\s*mx\.google\.com\b/i.test(value)) ?? '',
    },
    text: bodyText(raw.payload),
  };
}

// A header value made safe: no line breaks (they would start new headers), non-ASCII encoded.
function headerValue(value) {
  const flat = String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
  return /^[\x20-\x7e]*$/.test(flat) ? flat : `=?UTF-8?B?${Buffer.from(flat, 'utf8').toString('base64')}?=`;
}

// The raw mail Gmail sends. With `original` it is a reply in that thread ("Re:" subject,
// In-Reply-To and References set); without it, a new message with `subject`.
export function replyMime({ from, to, original, body, subject: newSubject = '' }) {
  const base = original?.subject ?? newSubject;
  const subject = !original || /^re:/i.test(base.trim()) ? base : `Re: ${base}`;
  original ??= {};
  const references = [original.references, original.messageId].filter(Boolean).join(' ').trim();
  const lines = [
    `From: ${headerValue(from)}`,
    `To: ${headerValue(to)}`,
    `Subject: ${headerValue(subject)}`,
    ...(original.messageId ? [`In-Reply-To: ${headerValue(original.messageId)}`] : []),
    ...(references ? [`References: ${headerValue(references)}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(String(body).replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n'),
  ];
  return Buffer.from(lines.join('\r\n'), 'utf8').toString('base64url');
}

export function createGmail({ accessToken, fetch: fetchImpl = fetch }) {
  async function call(path, { method = 'GET', body, signal } = {}) {
    const token = await accessToken();
    let response;
    try {
      response = await fetchImpl(`${API}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new RetryableError('Couldn’t reach Gmail.');
    }
    if (response.status === 429 || response.status >= 500) throw new RetryableError(`Gmail answered ${response.status}.`);
    const value = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Gmail refused ${method} ${path.split('?')[0]}: ${String(value?.error?.message ?? response.status).slice(0, 200)}`);
    return value;
  }

  return {
    // Inbox messages received after `afterSeconds` (epoch seconds), newest first, ids only.
    async listInbox({ afterSeconds, max = 50, signal }) {
      const q = encodeURIComponent(`in:inbox -from:me after:${Math.floor(afterSeconds)}`);
      const result = await call(`/messages?q=${q}&maxResults=${Math.min(max, 100)}`, { signal });
      return (result.messages ?? []).map((item) => ({ id: item.id, threadId: item.threadId }));
    },
    // Thread IDs with any non-self message (including bounces/spam) after `afterSeconds`, or null if truncated.
    async listInboundThreads({ afterSeconds, signal } = {}) {
      const ids = new Set();
      let pageToken = '';
      for (let page = 0; page < 5; page++) {
        const q = encodeURIComponent(`-from:me after:${Math.floor(afterSeconds)}`);
        const tokenParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
        const result = await call(`/messages?includeSpamTrash=true&q=${q}&maxResults=100${tokenParam}`, { signal });
        for (const item of result.messages ?? []) if (item.threadId) ids.add(item.threadId);
        if (!result.nextPageToken) return ids;
        pageToken = result.nextPageToken;
      }
      return null;
    },
    // Whether this account has ever sent mail to the address (its own Sent folder decides).
    async hasWrittenTo(address, { signal } = {}) {
      const clean = String(address ?? '').toLowerCase();
      if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(clean)) return false;
      const result = await call(`/messages?q=${encodeURIComponent(`in:sent to:"${clean}"`)}&maxResults=1`, { signal });
      return (result.messages ?? []).length > 0;
    },
    getMessage: async (id, { signal } = {}) => normalizeMessage(await call(`/messages/${encodeURIComponent(id)}?format=full`, { signal })),
    getThread: async (id, { signal } = {}) => (await call(`/threads/${encodeURIComponent(id)}?format=full`, { signal })).messages?.map(normalizeMessage) ?? [],
    // Label ids for the given names, creating any that don't exist yet.
    async labelIds(names, { signal } = {}) {
      const existing = (await call('/labels', { signal })).labels ?? [];
      const ids = {};
      for (const name of names) {
        const found = existing.find((label) => label.name === name);
        ids[name] = found ? found.id : (await call('/labels', { method: 'POST', body: { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' }, signal })).id;
      }
      return ids;
    },
    addLabels: (id, labelIds, { signal } = {}) => call(`/messages/${encodeURIComponent(id)}/modify`, { method: 'POST', body: { addLabelIds: labelIds }, signal }),
    // A new conversation; returns the ids so a follow-up can reply in the same thread.
    async sendNew({ from, to, subject, body, signal }) {
      const sent = await call('/messages/send', { method: 'POST', body: { raw: replyMime({ from, to, subject, body }) }, signal });
      return { id: sent.id, threadId: sent.threadId };
    },
    async sendReply({ from, to, original, body, signal }) {
      const sent = await call('/messages/send', { method: 'POST', body: { raw: replyMime({ from, to, original, body }), threadId: original.threadId }, signal });
      return { id: sent.id, threadId: sent.threadId };
    },
  };
}
