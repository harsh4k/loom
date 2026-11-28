import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSiteChecksJob, pageLinks } from '../src/jobs/site-checks.mjs';
import { normalizeProfile } from '../src/profile.mjs';

const response = (status, body = '') => ({ ok: status < 400, status, text: async () => body });

test('finds same-site links only, without fragments or duplicates', () => {
  const html = '<a href="/work">x</a><a href="/work#top">x</a><a href="https://other.example/x">x</a><a href="mailto:a@b.c">x</a><a href="#hash">x</a><a href="contact?a=1&amp;b=2">x</a>';
  assert.deepEqual(pageLinks(html, 'https://studio.example/'), ['https://studio.example/work', 'https://studio.example/contact?a=1&b=2']);
});

test('the profile keeps only real web addresses', () => {
  const { siteChecks } = normalizeProfile({ siteChecks: { sites: ['https://a.example', { url: 'http://b.example/', name: 'B' }, 'ftp://c.example', 'not a url'], warnDays: 500 } });
  assert.deepEqual(siteChecks.sites, [{ url: 'https://a.example/', name: 'a.example' }, { url: 'http://b.example/', name: 'B' }]);
  assert.equal(siteChecks.warnDays, 90);
  assert.deepEqual(normalizeProfile({}).siteChecks, { sites: [], warnDays: 14 });
});

test('reports down sites, expiring certificates and broken links, and notifies only about new problems', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loom-sites-'));
  const notices = [];
  let shopDown = true;
  const fetch = async (url, options) => {
    if (url === 'https://cafe.example/') return response(200, '<a href="/menu">Menu</a><a href="/gone">Old</a><a href="/api">API</a>');
    if (url === 'https://cafe.example/menu') return response(200);
    if (url === 'https://cafe.example/gone') return response(404);
    if (url === 'https://cafe.example/api') {
      if (options.method === 'HEAD') return response(405);
      assert.equal(options.headers?.Range, 'bytes=0-0');
      return response(200);
    }
    if (url === 'https://shop.example/') { if (shopDown) throw new Error('ECONNREFUSED'); return response(200, ''); }
    if (url === 'http://old.example/') return response(200, '');
    throw new Error(`unexpected ${url}`);
  };
  const certificate = async (host) => ({ 'cafe.example': { days: 5, trusted: true }, 'shop.example': { days: 200, trusted: true } })[host];
  const job = createSiteChecksJob({
    stateFile: path.join(dir, 'state.json'), notify: (title, body) => notices.push(body), fetch, certificate,
    profile: () => normalizeProfile({ siteChecks: { sites: [{ url: 'https://cafe.example', name: 'Cafe' }, { url: 'https://shop.example', name: 'Shop' }, { url: 'http://old.example', name: 'Old' }] } }),
  });
  try {
    const first = await job.run({});
    assert.match(first.summary, /^3 of 3 sites need attention\./);
    assert.match(first.summary, /Cafe: its SSL certificate expires in 5 days; 1 broken link: \/gone \(404\)/, 'a HEAD refusal is retried with GET, not reported');
    assert.match(first.summary, /Shop: the site is down or not answering/);
    assert.match(first.summary, /Old: it isn’t served over HTTPS/);
    assert.equal(notices.length, 1);

    await job.run({});
    assert.equal(notices.length, 1, 'the same problems the next day raise no new notice');

    shopDown = false;
    const third = await job.run({});
    assert.doesNotMatch(third.summary, /Shop/, 'a site that recovers drops out of the report');
    assert.equal(notices.length, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('with no sites listed it says how to add them', async () => {
  const job = createSiteChecksJob({ stateFile: 'unused', notify: () => {}, profile: () => normalizeProfile({}) });
  assert.match((await job.run({})).summary, /Add one on this page/);
});
