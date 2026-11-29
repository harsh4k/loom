// Checks a lead before its first email: is it a business we should write to, can its address
// receive mail at all, and does it already have a website (then it is not who we are looking for)?
// A mailbox that does not exist on a real domain only shows up as a bounce after sending;
// recordThreadResponse handles that.
import { resolve4, resolveMx } from 'node:dns/promises';

const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.in', 'yahoo.in', 'ymail.com', 'rediffmail.com',
  'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com',
  'zoho.com', 'zohomail.in', 'gmx.com', 'mail.com', 'yandex.com', 'indiatimes.com', 'sify.com', 'vsnl.net', 'vsnl.com']);
// Embassies, consulates, government offices and similar: never cold-mailed.
const OFF_LIMITS_KIND = /^(diplomatic|government|embassy|consulate|townhall|police|courthouse|political party|politician|religion|place of worship|ngo|association|union)$/i;
const OFF_LIMITS_NAME = /\b(consulate|embassy|high commission|ministry|municipal corporation|police station|collectorate)\b/i;
const OFF_LIMITS_DOMAIN = /(^|\.)(gov|gob|gouv|mil)(\.[a-z]{2})?$|(^|\.)(nic|gov)\.in$/i;
const PERMANENT_DNS = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN']);

export const domainOf = (email) => String(email ?? '').toLowerCase().split('@')[1] ?? '';

export function offLimitsReason(lead) {
  if (OFF_LIMITS_KIND.test(String(lead.kind ?? '').trim())) return `It is listed as “${lead.kind}” on the map, not a business.`;
  if (OFF_LIMITS_NAME.test(String(lead.name ?? ''))) return 'It is a government or diplomatic office, not a business.';
  if (OFF_LIMITS_DOMAIN.test(domainOf(lead.email))) return 'Its email is a government address.';
  return null;
}

// { ok: true } | { ok: false, permanent: true, reason } | { ok: false, permanent: false, reason }
async function mailDomain(domain, dns) {
  try {
    const records = await dns.resolveMx(domain);
    if (records.some((record) => record.exchange && record.exchange !== '.')) return { ok: true };
    if (records.length) return { ok: false, permanent: true, reason: `${domain} says it accepts no email.` };
  } catch (error) {
    if (!PERMANENT_DNS.has(error?.code)) return { ok: false, permanent: false, reason: `Couldn’t look up ${domain} (${error?.code ?? 'DNS error'}).` };
  }
  // No MX record: mail may still go to the domain's own address (RFC 5321 fallback).
  try {
    if ((await dns.resolve4(domain)).length) return { ok: true };
  } catch (error) {
    if (!PERMANENT_DNS.has(error?.code)) return { ok: false, permanent: false, reason: `Couldn’t look up ${domain} (${error?.code ?? 'DNS error'}).` };
  }
  return { ok: false, permanent: true, reason: `The email domain ${domain} doesn’t exist.` };
}

async function liveSite(domain, fetchImpl) {
  for (const host of [domain, `www.${domain}`]) {
    try {
      const response = await fetchImpl(`https://${host}/`, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(8000), headers: { Range: 'bytes=0-0' } });
      response.body?.cancel?.().catch(() => {});
      if (response.status < 400) return `https://${host}/`;
    } catch { /* no site on this host */ }
  }
  return null;
}

// Returns null when the lead may be emailed now, or { state, note } to record instead,
// or { later: reason } when a lookup failed for a reason that may clear up.
export function createLeadScreen({ dns = { resolveMx, resolve4 }, fetch: fetchImpl = fetch } = {}) {
  const domains = new Map();
  return async function screenLead(lead) {
    const offLimits = offLimitsReason(lead);
    if (offLimits) return { state: 'done', note: offLimits };
    const domain = domainOf(lead.email);
    if (FREE_MAIL.has(domain)) return null;
    if (!domains.has(domain)) {
      const mail = await mailDomain(domain, dns);
      domains.set(domain, { mail, site: mail.ok ? await liveSite(domain, fetchImpl) : null });
    }
    const { mail, site } = domains.get(domain);
    if (!mail.ok && !mail.permanent) return { later: mail.reason };
    if (!mail.ok) return lead.phone ? { state: 'call', note: `${mail.reason} Call instead.` } : { state: 'bounced', note: mail.reason };
    if (site) return { state: 'done', note: `They already have a website at ${site}.` };
    return null;
  };
}
