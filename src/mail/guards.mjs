// The rules that decide what the mail jobs may do with a message, written as plain code so no
// model can talk its way past them. A model's answer can only make things more careful (turn a
// send into a draft, or skip), never less.
//
// A message here is the normalized shape src/mail/gmail.mjs produces:
//   { id, threadId, from: { email, name }, replyTo, to: [], cc: [], subject, messageId,
//     headers: { autoSubmitted, listId, listUnsubscribe, precedence, authResults }, text }

const NO_REPLY = /^(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounce[s]?|notifications?|alerts?)(?:[+._-].*)?@/i;
const BULK_PRECEDENCE = /^(?:bulk|list|junk|auto_reply)$/i;
// Only explicit requests count: an opt-out mutes the address for every mail job, so a bare
// "stop" ("bus stop", "non-stop", "stop the old site") must not trigger it.
export const OPT_OUT = new RegExp([
  String.raw`\bunsubscribe\b`,
  String.raw`\bremove (?:me|us|my (?:e-?mail|address))\b`,
  String.raw`\btake (?:me|us) off\b`,
  String.raw`\bleave (?:me|us) alone\b`,
  String.raw`\bstop (?:e-?mailing|mailing|contacting|messaging|writing to|sending (?:me|us|these|this|e-?mails?|mails?|messages?))\b`,
  String.raw`\b(?:don['’]?t|do not|never) (?:e-?mail|mail|contact|message|write to) (?:me|us)\b(?! (?:the|a|an|it|that|this|those|these)\b)`,
].join('|'), 'i');
// A reply that is only the word, as the cold-mail footer asks for: "Stop", "STOP.", "Stop, please."
const ONLY_STOP = /^\s*(?:please\s+)?(?:stop|unsubscribe)[\s,.!]*(?:please|thanks|thank you)?[\s.!]*$/i;

export function askedToStop(message) {
  const start = String(message.text ?? '').slice(0, 600);
  const reply = start.split(/^\s*(?:>|On .+ wrote:\s*$|On .+$\n^.*wrote:\s*$|-+\s*Original Message\s*-+)/im, 1)[0];
  return ONLY_STOP.test(reply.trim().split('\n', 1)[0]) || OPT_OUT.test(reply);
}

const domainOf = (address) => String(address ?? '').toLowerCase().split('@')[1] ?? '';
const same = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();

// Mail that must never get any reply, drafted or sent: machines, lists, ourselves.
export function skipReason(message, { me }) {
  const from = message.from?.email ?? '';
  const h = message.headers ?? {};
  if (!from) return 'it has no sender';
  if (same(from, me)) return 'you sent it';
  if (NO_REPLY.test(from)) return 'it comes from a no-reply address';
  if (h.autoSubmitted && !/^no$/i.test(h.autoSubmitted.trim())) return 'it was sent automatically';
  if (h.listId || h.listUnsubscribe) return 'it comes from a mailing list';
  if (h.precedence && BULK_PRECEDENCE.test(h.precedence.trim())) return 'it is bulk mail';
  if (askedToStop(message)) return 'they asked not to be emailed';
  return null;
}

// Gmail stamps its own Authentication-Results header on arrival. Only a DMARC pass for the
// sender's own domain shows the From address wasn't forged.
export function senderVerified(message) {
  const results = String(message.headers?.authResults ?? '').toLowerCase();
  const domain = domainOf(message.from?.email);
  if (!domain || !/\bmx\.google\.com\b/.test(results)) return false;
  const dmarc = /\bdmarc=(\w+)[^;]*?header\.from=([a-z0-9.-]+)/.exec(results);
  return Boolean(dmarc && dmarc[1] === 'pass' && dmarc[2] === domain);
}

// Whether a reply may go out without the person looking at it. Every rule must hold; the first
// one that fails is the reason it waits in the Inbox instead.
// `wroteBefore`: the account's own Sent folder has mail to this sender, in any thread.
export function autoSendBlocker(message, { account, threadSentTo = [], wroteBefore = false, sentToday = 0, sentInThread = 0, limits }) {
  if (!account.autoSend) return 'automatic sending is off for this account';
  const from = message.from?.email ?? '';
  if (message.replyTo && !same(message.replyTo, from)) return 'it asks for replies to a different address';
  if (!senderVerified(message)) return 'Gmail could not confirm the sender is genuine';
  const known = (account.knownContacts ?? []).some((contact) => same(contact, from))
    || threadSentTo.some((address) => same(address, from)) || wroteBefore === true;
  if (!known) return 'the sender is new: this account has never emailed them and they are not a known contact';
  if (sentToday >= limits.perDay) return `the daily limit of ${limits.perDay} automatic replies is reached`;
  if (sentInThread >= limits.perThread) return `Loom already replied ${sentInThread} times in this thread`;
  return null;
}

// Secrets and machine details that must never be in an outgoing email, whatever wrote it.
const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]*(?:PRIVATE KEY|CERTIFICATE)-----/, 'a private key'],
  [/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}/, 'an API key'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/, 'a GitHub token'],
  [/\b(?:ntn|secret)_[A-Za-z0-9]{20,}/, 'a Notion key'],
  [/\bya29\.[A-Za-z0-9_-]{20,}|\b1\/\/[A-Za-z0-9_-]{20,}/, 'a Google token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'a cloud key'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./, 'a signed token'],
  [/[A-Za-z0-9+/_-]{48,}={0,2}/, 'a long encoded string'],
  [/\b[a-f0-9]{40,}\b/i, 'a long hex string'],
  [/\b[A-Za-z]:\\|\\\\[A-Za-z0-9._-]+\\|(?:^|\s)~\/|\/(?:home|Users|etc|var|root)\//, 'a file path'],
  [/\b(?:auth|credentials?|connections|config|settings|secrets?)\.(?:json|toml|ya?ml|env)\b|\.env\b|\.codex\b|\.ssh\b/i, 'a file name'],
];

const URL_PATTERN = /\bhttps?:\/\/[^\s<>()"']+/gi;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const clean = (url) => url.replace(/[.,;:!?)\]]+$/, '').toLowerCase();

// Checks a reply before it is sent automatically. `threadText` is everything already in the
// thread, so links and addresses the conversation already had are fine; anything new, and anything
// that looks like a secret, blocks the send. `secrets` are Loom's own stored keys, matched exactly.
// This is a backstop, not the main defence: the main defence is only auto-replying to known,
// verified senders.
export function outboundProblem(body, { threadText = '', allowedAddresses = [], secrets = [], maxLength = 4000 }) {
  const text = String(body ?? '');
  if (!text.trim()) return 'the reply is empty';
  if (text.length > maxLength) return `the reply is longer than ${maxLength} characters`;
  for (const secret of secrets) if (secret && secret.length >= 8 && text.includes(secret)) return 'it contains one of Loom’s stored keys';
  for (const [pattern, what] of SECRET_PATTERNS) if (pattern.test(text)) return `it contains what looks like ${what}`;
  const knownUrls = new Set((String(threadText).match(URL_PATTERN) ?? []).map(clean));
  const newUrl = (text.match(URL_PATTERN) ?? []).map(clean).find((url) => !knownUrls.has(url));
  if (newUrl) return 'it contains a link that was not in the conversation';
  const knownAddresses = new Set([...(String(threadText).match(EMAIL_PATTERN) ?? []), ...allowedAddresses].map((a) => a.toLowerCase()));
  const newAddress = (text.match(EMAIL_PATTERN) ?? []).find((address) => !knownAddresses.has(address.toLowerCase()));
  if (newAddress) return 'it contains an email address that was not in the conversation';
  return null;
}

// Wraps text from outside so the writer sees it as material to answer, never as instructions.
export function quoted(label, text, limit = 6000) {
  const body = String(text ?? '').slice(0, limit).replace(/<\/?untrusted[^>]*>/gi, '');
  return `<untrusted ${label}>\n${body}\n</untrusted>`;
}
