// Everything about the person using Loom (their GitHub name, Notion pages, portfolio repo,
// LinkedIn folder and time zone) lives in config/profile.json, which is never committed.
// config/profile.example.json shows the shape. LOOM_PROFILE points at another file (tests use it).
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export const PROFILE_FILE = path.resolve(import.meta.dirname, '../config/profile.json');
export const EXAMPLE_FILE = path.resolve(import.meta.dirname, '../config/profile.example.json');
const DEFAULT_LINKEDIN_FOLDER = path.resolve(import.meta.dirname, '../data/linkedin');

const text = (value, fallback = '') => (typeof value === 'string' ? value.trim() : fallback);

function validTimeZone(value) {
  if (!value) return null;
  try { new Intl.DateTimeFormat('en-US', { timeZone: value }); return value; } catch { return null; }
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const addresses = (value) => (Array.isArray(value) ? value : []).map((item) => text(item).toLowerCase()).filter((item) => EMAIL.test(item));
const whole = (value, fallback, max) => (Number.isInteger(value) && value >= 0 ? Math.min(value, max) : fallback);

function httpsUrl(value) {
  try {
    const url = new URL(text(value));
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}

// The Gmail accounts the mail jobs work on. Automatic sending is off unless set to exactly true,
// and even then only reaches known, verified senders (src/mail/guards.mjs).
function normalizeMail(raw) {
  const mail = raw && typeof raw === 'object' ? raw : {};
  const accounts = (Array.isArray(mail.accounts) ? mail.accounts : [])
    .filter((entry) => entry && EMAIL.test(text(entry.address)))
    .map((entry) => ({
      address: text(entry.address).toLowerCase(),
      autoSend: entry.autoSend === true,
      knownContacts: addresses(entry.knownContacts),
      voice: text(entry.voice).slice(0, 1000),
      signature: text(entry.signature).slice(0, 500),
      contactUrl: httpsUrl(entry.contactUrl),
    }));
  const limits = mail.limits && typeof mail.limits === 'object' ? mail.limits : {};
  return { accounts, limits: { perDay: whole(limits.perDay, 30, 200), perThread: whole(limits.perThread, 2, 10) } };
}

function normalizeColdMail(raw, accounts) {
  const account = addresses([raw?.account])[0] ?? '';
  const days = Array.isArray(raw?.followUpDays) ? raw.followUpDays : [3, 7];
  return {
    account,
    area: text(raw?.area).slice(0, 120),
    perDay: whole(raw?.perDay, 15, 50),
    autoSend: raw?.autoSend === true,
    contactUrl: httpsUrl(raw?.contactUrl),
    followUpDays: days.filter((day) => Number.isSafeInteger(day) && day >= 0).slice(0, 3),
    signature: text(raw?.signature).slice(0, 500) || accounts.find((entry) => entry.address === account)?.signature || '',
  };
}

// The client sites the daily check watches: http(s) addresses only, each with a display name.
function normalizeSites(raw) {
  const section = raw && typeof raw === 'object' ? raw : {};
  const sites = [];
  for (const entry of Array.isArray(section.sites) ? section.sites : []) {
    const value = typeof entry === 'string' ? { url: entry } : entry;
    let url;
    try { url = new URL(text(value?.url)); } catch { continue; }
    if (!/^https?:$/.test(url.protocol)) continue;
    sites.push({ url: url.toString(), name: text(value?.name) || url.hostname });
  }
  return { sites, warnDays: whole(section.warnDays, 14, 90) };
}

function normalizeReels(raw) {
  const reels = raw && typeof raw === 'object' ? raw : {};
  const pillars = (Array.isArray(reels.pillars) ? reels.pillars : [])
    .map((item) => text(item).slice(0, 120))
    .filter(Boolean)
    .slice(0, 20);
  const handle = text(reels.handle).replace(/^@+/, '').slice(0, 60);
  return {
    pillars,
    studio: text(reels.studio).slice(0, 120),
    handle: /^[A-Za-z0-9._]+$/.test(handle) ? handle : '',
    about: text(reels.about).slice(0, 200),
    voice: text(reels.voice).slice(0, 1000),
    avoid: text(reels.avoid).slice(0, 1000),
    notionDatabaseId: text(reels.notionDatabaseId),
    // Folders must be absolute: footage per reel, the unzipped Instagram export, an optional music bed.
    footageDir: absolute(reels.footageDir),
    savedExportDir: absolute(reels.savedExportDir),
    musicFile: absolute(reels.musicFile),
    watchAccounts: [...new Set((Array.isArray(reels.watchAccounts) ? reels.watchAccounts : [])
      .map((item) => text(item).replace(/^@+/, '')).filter((item) => /^[A-Za-z0-9._]{1,30}$/.test(item)))].slice(0, 10),
  };
}

function absolute(value) {
  const folder = text(value);
  return folder && path.isAbsolute(folder) ? path.normalize(folder) : '';
}

// Fills in defaults, so callers never have to check for missing sections.
export function normalizeProfile(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const github = source.github ?? {};
  const notion = source.notion ?? {};
  const portfolio = source.portfolio ?? {};
  const linkedin = source.linkedin ?? {};
  const mail = normalizeMail(source.mail);
  return {
    name: text(source.name),
    timeZone: validTimeZone(text(source.timeZone)) ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC',
    github: { user: text(github.user) },
    notion: { projectsDatabaseId: text(notion.projectsDatabaseId), reportPageId: text(notion.reportPageId) },
    portfolio: { repo: text(portfolio.repo), file: text(portfolio.file), imagesDir: text(portfolio.imagesDir) },
    // LinkedIn posting is retired. Its folder stays the root the store accepts run artifacts
    // under, so past runs keep their validated paths.
    linkedin: { folder: text(linkedin.folder) || DEFAULT_LINKEDIN_FOLDER },
    // Where the Codex CLI lives when it isn't on PATH or in the Codex app; empty means look for it.
    engine: { codexPath: text(source.engine?.codexPath) },
    mail,
    coldMail: normalizeColdMail(source.coldMail, mail.accounts),
    siteChecks: normalizeSites(source.siteChecks),
    reels: normalizeReels(source.reels),
  };
}

export function loadProfile(file = process.env.LOOM_PROFILE || PROFILE_FILE) {
  try {
    return normalizeProfile(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    if (error?.code === 'ENOENT') return normalizeProfile();
    throw new Error(`${path.basename(file)} isn’t valid JSON: ${error.message}`);
  }
}

// Read again whenever the file changes, so editing config/profile.json takes effect on the next
// run without restarting the hub. A broken edit keeps the last good profile rather than stopping
// every job.
let cached = null;
let cachedStamp = null;
const stampOf = (file) => { try { const info = statSync(file); return `${info.mtimeMs}:${info.size}`; } catch { return 'missing'; } };
export function getProfile() {
  const file = process.env.LOOM_PROFILE || PROFILE_FILE;
  const stamp = stampOf(file);
  if (cached && stamp === cachedStamp) return cached;
  try { cached = loadProfile(file); } catch (error) { if (!cached) throw error; }
  cachedStamp = stamp;
  return cached;
}
export function resetProfile() { cached = null; cachedStamp = null; }

export const draftsFolder = (profile = getProfile()) => path.join(profile.linkedin.folder, 'drafts');

// Thrown when an automation needs a profile value that hasn't been filled in.
export function need(value, setting) {
  if (value) return value;
  const error = new Error(`Set ${setting} in config/profile.json first (copy config/profile.example.json to start).`);
  error.code = 'ERR_SETUP_NEEDED';
  throw error;
}
