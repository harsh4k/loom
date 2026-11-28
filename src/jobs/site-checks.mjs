// Client site checks: once a day, for every site in the profile, is it up, how long until its SSL
// certificate runs out, and do the links on its home page still work. Only problems that are new
// since the last check raise a notice, so a site that stays down doesn't notify every day.
import { readFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import tls from 'node:tls';
import { getProfile } from '../profile.mjs';

const PAGE_TIMEOUT_MS = 20_000;
const LINK_TIMEOUT_MS = 10_000;
const SLOW_MS = 5_000;
const LINK_LIMIT = 40;
const DAY_MS = 24 * 60 * 60 * 1000;

// How many days the site's certificate has left, straight from the TLS handshake.
export function certificateDays(hostname, { port = 443, now = Date.now(), connect = tls.connect, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: hostname, port, servername: hostname, rejectUnauthorized: false });
    const fail = (error) => { socket.destroy(); reject(error); };
    socket.setTimeout?.(timeoutMs, () => fail(new Error('The certificate check timed out.')));
    socket.once('error', fail);
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      const authorized = socket.authorized;
      const reason = socket.authorizationError;
      socket.end();
      if (!cert?.valid_to) { reject(new Error('The site sent no certificate.')); return; }
      resolve({ days: Math.floor((Date.parse(cert.valid_to) - now) / DAY_MS), trusted: authorized, reason: reason ? String(reason) : null });
    });
  });
}

// Same-site links on the page, absolute, without fragments, at most LINK_LIMIT.
export function pageLinks(html, base) {
  const origin = new URL(base).origin;
  const found = new Set();
  for (const match of String(html).matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"'#][^"']*)["']/gi)) {
    try {
      const url = new URL(match[1].replace(/&amp;/g, '&'), base);
      if (url.origin !== origin || !/^https?:$/.test(url.protocol)) continue;
      url.hash = '';
      found.add(url.toString());
    } catch { /* Not a usable link. */ }
    if (found.size >= LINK_LIMIT) break;
  }
  return [...found];
}

const LINK_CONCURRENCY = 5;

export function createSiteChecksJob({ stateFile, notify, siteList = { list: () => [] }, fetch: fetchImpl = fetch, certificate = certificateDays, profile = getProfile, now = () => Date.now() }) {
  async function get(url, { method = 'GET', headers = {}, timeoutMs, signal }) {
    const started = now();
    const limit = AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(url, {
      method, redirect: 'follow', headers: { 'User-Agent': 'Loom site check (owner monitoring)', ...headers },
      signal: signal ? AbortSignal.any([signal, limit]) : limit,
    });
    return { response, ms: now() - started };
  }

  async function checkLink(link, signal) {
    try {
      let { response } = await get(link, { method: 'HEAD', timeoutMs: LINK_TIMEOUT_MS, signal });
      // Some servers refuse HEAD; ask for the first byte only so big assets aren't downloaded.
      if (response.status === 405 || response.status === 501) {
        await response.body?.cancel?.().catch(() => {});
        ({ response } = await get(link, { headers: { Range: 'bytes=0-0' }, timeoutMs: LINK_TIMEOUT_MS, signal }));
      }
      const status = response.status;
      await response.body?.cancel?.().catch(() => {});
      return status >= 400 ? `${new URL(link).pathname} (${status})` : null;
    } catch (error) {
      if (signal?.aborted) throw error;
      return `${new URL(link).pathname} (no answer)`;
    }
  }

  async function checkSite(site, { warnDays, signal }) {
    const problems = [];
    let html = '';
    let ms = null;
    try {
      const page = await get(site.url, { timeoutMs: PAGE_TIMEOUT_MS, signal });
      ms = page.ms;
      if (!page.response.ok) problems.push(`the home page answers ${page.response.status}`);
      else html = await page.response.text();
      if (ms > SLOW_MS) problems.push(`the home page took ${(ms / 1000).toFixed(1)} s to answer`);
    } catch (error) {
      if (signal?.aborted) throw error;
      problems.push('the site is down or not answering');
    }
    const host = new URL(site.url).hostname;
    if (site.url.startsWith('https:')) {
      try {
        const cert = await certificate(host);
        if (!cert.trusted) problems.push(`its SSL certificate isn’t trusted (${cert.reason ?? 'unknown reason'})`);
        else if (cert.days < 0) problems.push('its SSL certificate has expired');
        else if (cert.days <= warnDays) problems.push(`its SSL certificate expires in ${cert.days} ${cert.days === 1 ? 'day' : 'days'}`);
      } catch (error) {
        problems.push(`the SSL check failed: ${String(error?.message ?? error).slice(0, 120)}`);
      }
    } else problems.push('it isn’t served over HTTPS');
    const links = html ? pageLinks(html, site.url) : [];
    const results = new Array(links.length).fill(null);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(LINK_CONCURRENCY, links.length) }, async () => {
      while (cursor < links.length && !signal?.aborted) {
        const index = cursor++;
        results[index] = await checkLink(links[index], signal);
      }
    }));
    const broken = results.filter(Boolean);
    if (broken.length) problems.push(`${broken.length} broken ${broken.length === 1 ? 'link' : 'links'}: ${broken.slice(0, 5).join(', ')}${broken.length > 5 ? ', …' : ''}`);
    return { problems, ms };
  }

  return {
    async run(context) {
      const { sites: listed, warnDays } = profile().siteChecks;
      // Sites from the profile and from the dashboard, each once.
      const sites = [...listed, ...siteList.list()].filter((site, index, all) => all.findIndex((other) => other.url === site.url) === index);
      if (!sites.length) return { summary: 'No sites to check yet. Add one on this page.' };
      let state = {};
      try { state = JSON.parse(readFileSync(stateFile, 'utf8')) ?? {}; } catch { state = {}; }
      const lines = [];
      const fresh = [];
      for (const site of sites) {
        if (context.signal?.aborted) break;
        context.report?.(`Checking ${site.name}.`);
        const { problems } = await checkSite(site, { warnDays, signal: context.signal });
        const before = new Set(state[site.url]?.problems ?? []);
        const newOnes = problems.filter((problem) => !before.has(problem));
        state[site.url] = { problems, checkedAt: new Date(now()).toISOString() };
        if (problems.length) lines.push(`${site.name}: ${problems.join('; ')}`);
        if (newOnes.length) fresh.push(`${site.name}: ${newOnes.join('; ')}`);
      }
      await writeFile(`${stateFile}.tmp`, JSON.stringify(state, null, 2));
      await rename(`${stateFile}.tmp`, stateFile);
      if (fresh.length) notify('Client site problem', fresh.join(' · ').slice(0, 250));
      return { summary: lines.length ? `${lines.length} of ${sites.length} sites need attention. ${lines.join(' · ')}`.slice(0, 500) : `All ${sites.length} sites are up, with valid certificates and working links.` };
    },
  };
}
