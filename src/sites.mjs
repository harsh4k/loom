// The sites the daily check watches that were added from the dashboard, kept in
// data/site-list.json. Sites listed in config/profile.json are watched too; this file only holds
// the ones added or removed in Loom.
import { readFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';

const LIMIT = 100;

// A pasted address made usable: "client.com" becomes https://client.com/. Null when it can't be.
export function siteUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text || text.length > 300) return null;
  let url;
  try { url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`); } catch { return null; }
  if (!/^https?:$/.test(url.protocol) || !url.hostname.includes('.') || url.username || url.password) return null;
  // Loom's own machine and private networks are not client sites.
  if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.)/i.test(url.hostname) || /^172\.(1[6-9]|2\d|3[01])\./.test(url.hostname) || url.hostname.endsWith('.local')) return null;
  url.hash = '';
  return url.toString();
}

export function openSiteList(file) {
  function load() {
    try {
      const value = JSON.parse(readFileSync(file, 'utf8'));
      return Array.isArray(value?.sites) ? value.sites.filter((site) => site && typeof site.url === 'string') : [];
    } catch { return []; }
  }
  async function save(sites) {
    await writeFile(`${file}.tmp`, `${JSON.stringify({ sites }, null, 2)}\n`);
    await rename(`${file}.tmp`, file);
  }
  return {
    list: load,
    async add({ url, name }) {
      const clean = siteUrl(url);
      if (!clean) throw new RangeError('That isn’t a web address Loom can check. Paste something like client-site.com.');
      const sites = load();
      if (sites.some((site) => site.url === clean)) throw new RangeError('That site is already being checked.');
      if (sites.length >= LIMIT) throw new RangeError(`Loom checks at most ${LIMIT} sites.`);
      const site = { url: clean, name: String(name ?? '').trim().slice(0, 80) || new URL(clean).hostname, addedAt: new Date().toISOString() };
      await save([...sites, site]);
      return site;
    },
    async remove(url) {
      const sites = load();
      const kept = sites.filter((site) => site.url !== url);
      if (kept.length === sites.length) throw new RangeError('That site isn’t in the list.');
      await save(kept);
    },
  };
}
