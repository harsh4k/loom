import assert from 'node:assert/strict';
import test from 'node:test';
import { toLead } from '../src/leads/osm.mjs';
import { createLeadScreen, offLimitsReason } from '../src/leads/screen.mjs';

const lead = (email, extra = {}) => ({ name: 'Cafe One', kind: 'cafe', email, phone: '', ...extra });
const dnsError = (code) => Object.assign(new Error(code), { code });

function screenWith({ mx = {}, a = {}, sites = [] } = {}) {
  const lookups = [];
  const dns = {
    resolveMx: async (domain) => { lookups.push(domain); if (mx[domain] instanceof Error) throw mx[domain]; return mx[domain] ?? []; },
    resolve4: async (domain) => { if (a[domain] instanceof Error) throw a[domain]; if (!a[domain]) throw dnsError('ENODATA'); return a[domain]; },
  };
  const fetch = async (url) => ({ status: sites.some((site) => url.startsWith(site)) ? 200 : 404, body: null });
  return { screen: createLeadScreen({ dns, fetch }), lookups };
}

test('consulates, embassies and government addresses are never emailed', () => {
  assert.match(offLimitsReason(lead('info@mofa.gov.sa', { name: 'Royal Consulate General' })), /not a business/);
  assert.match(offLimitsReason(lead('mission@mofa.gov.bd')), /government address/);
  assert.match(offLimitsReason(lead('a@x.nic.in')), /government address/);
  assert.match(offLimitsReason(lead('a@shop.in', { kind: 'diplomatic' })), /not a business/);
  assert.equal(offLimitsReason(lead('owner@gmail.com')), null);
  assert.equal(offLimitsReason(lead('hello@governance-cafe.in')), null);
  assert.equal(toLead({ type: 'node', id: 1, tags: { name: 'Consulate', office: 'diplomatic', email: 'a@b.sa' } }), null);
});

test('a domain that cannot receive mail is never emailed; a phone lead goes to the call list', async () => {
  const { screen } = screenWith({ mx: { 'gone.in': dnsError('ENOTFOUND') }, a: { 'gone.in': dnsError('ENOTFOUND') } });
  assert.deepEqual(await screen(lead('a@gone.in')), { state: 'bounced', note: 'The email domain gone.in doesn’t exist.' });
  assert.equal((await screen(lead('a@gone.in', { phone: '+91 1' }))).state, 'call');
  const nullMx = screenWith({ mx: { 'nomail.in': [{ exchange: '.', priority: 0 }] } });
  assert.match((await nullMx.screen(lead('a@nomail.in'))).note, /accepts no email/);
});

test('a lookup that fails for a passing reason skips the lead only for now', async () => {
  const { screen } = screenWith({ mx: { 'flaky.in': dnsError('ETIMEOUT') } });
  assert.match((await screen(lead('a@flaky.in'))).later, /ETIMEOUT/);
});

test('free mail passes without lookups; a business domain with a live site is not who we look for', async () => {
  const { screen, lookups } = screenWith({
    mx: { 'tewaris.com': [{ exchange: 'mx.tewaris.com', priority: 1 }], 'nosite.in': [{ exchange: 'mx.nosite.in', priority: 1 }] },
    sites: ['https://www.tewaris.com/'],
  });
  assert.equal(await screen(lead('owner@gmail.com')), null);
  assert.deepEqual(lookups, []);
  assert.match((await screen(lead('help@tewaris.com'))).note, /already have a website at https:\/\/www\.tewaris\.com\//);
  assert.equal(await screen(lead('a@nosite.in')), null);
  await screen(lead('b@nosite.in'));
  assert.deepEqual(lookups, ['tewaris.com', 'nosite.in'], 'each domain is looked up once per run');
});
