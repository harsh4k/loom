import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RetryableError } from '../src/errors.mjs';
import { findLeads, leadQuery, toLead } from '../src/leads/osm.mjs';
import { openLeads } from '../src/leads/store.mjs';

const caf = (id, tags) => ({ type: 'node', id, tags: { name: 'A café', amenity: 'cafe', ...tags } });
const servers = ['https://first.example/api/interpreter', 'https://second.example/api/interpreter', 'https://third.example/api/interpreter'];

test('reads the first valid public email and phone and rejects names without contact details', () => {
  assert.deepEqual(toLead(caf(1, {
    email: 'unavailable',
    'contact:email': 'SERVER; Owner@Cafe.example; backup@cafe.example',
    phone: 'none; +91 12345 67890',
    'addr:street': 'Main Road',
    instagram: 'cafe',
  })), {
    id: 'osm:node/1', name: 'A café', kind: 'cafe', email: 'owner@cafe.example',
    phone: '+91 12345 67890', address: 'Main Road', instagram: 'cafe',
  });
  assert.equal(toLead(caf(2, { shop: 'hairdresser', 'contact:phone': '022 2456 7890' })).kind, 'hairdresser shop');
  assert.equal(toLead(caf(3, {})), null);
  assert.equal(toLead(caf(4, { name: '', email: 'owner@cafe.example' })), null);
});

test('queries an administrative area, excludes website tags and limits both sets', () => {
  const ql = leadQuery('Mumbai', 50);
  assert.ok(ql.includes('area["name"="Mumbai"]["boundary"="administrative"]'));
  assert.ok(ql.includes('area["name"="Mumbai"]["admin_level"]'));
  assert.ok(ql.includes('[!"website"][!"contact:website"][!"url"]'));
  assert.match(ql, /\.email out tags 50;.*out tags 50;$/);
});

test('findLeads keeps up to limit email leads and up to limit phone-only leads', async () => {
  const elements = [
    caf(1, { email: 'a@cafe.example' }),
    caf(2, { email: 'b@cafe.example' }),
    caf(3, { phone: '+91 98765 43210' }),
    caf(4, { phone: '+91 98765 43211' }),
  ];
  const results = await findLeads({ area: 'Mumbai', limit: 2, servers: [servers[0]], fetch: async () => Response.json({ elements }) });
  assert.equal(results.filter((lead) => lead.email).length, 2);
  assert.equal(results.filter((lead) => !lead.email && lead.phone).length, 2);
});

test('Overpass retries the same query on 504 and network error and discards names-only results', async () => {
  const seen = [];
  const results = await findLeads({
    area: 'Mumbai', limit: 50, servers,
    fetch: async (url, request) => {
      seen.push([url, request.body.get('data')]);
      if (url === servers[0]) return new Response(null, { status: 504 });
      if (url === servers[1]) throw new TypeError('network error');
      return Response.json({ elements: [caf(1, { email: 'owner@cafe.example' }), caf(2, {})] });
    },
  });
  assert.deepEqual(seen, servers.map((server) => [server, leadQuery('Mumbai', 50)]));
  assert.deepEqual(results.map((lead) => lead.email), ['owner@cafe.example']);
});

test('a partially computed Overpass result is retried and all failures are retryable', async () => {
  const results = await findLeads({
    area: 'Mumbai', servers: servers.slice(0, 2),
    fetch: async (url) => Response.json(url === servers[0]
      ? { remark: 'runtime error: query timed out', elements: [] }
      : { elements: [caf(2, { phone: '8361234567' })] }),
  });
  assert.equal(results.length, 1);
  await assert.rejects(findLeads({
    area: 'Mumbai', servers, fetch: async () => new Response(null, { status: 504 }),
  }), RetryableError);
});

test('lead state persists, phone-only leads go to the call list, and follow-ups use consecutive gaps', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loom-leads-'));
  const first = Date.parse('2026-11-29T08:00:00Z');
  let now = first;
  const leads = openLeads(path.join(dir, 'hub.sqlite'), { now: () => now });
  const email = toLead(caf(1, { email: 'owner@cafe.example' }));
  const phone = toLead(caf(2, { phone: '8361234567' }));
  const day = 86_400_000;
  try {
    assert.equal(leads.addFound([email, phone]), 2);
    assert.equal(leads.addFound([email, { ...phone, email: 'another@cafe.example' }]), 0);
    assert.deepEqual(leads.callList().map(({ id, state }) => [id, state]), [[phone.id, 'call']]);
    leads.markSent(email.id, { step: 1, threadId: 't1', messageId: 'm1' });
    assert.deepEqual(leads.dueFollowUp(first + 3 * day - 1, [3, 7]), []);
    now = first + 3 * day;
    assert.deepEqual(leads.dueFollowUp(now, [3, 7]).map(({ step }) => step), [1]);
    leads.markSent(email.id, { step: 2, threadId: 't1', messageId: 'm2' });
    assert.deepEqual(leads.dueFollowUp(now + 7 * day - 1, [3, 7]), []);
    now += 7 * day;
    assert.deepEqual(leads.dueFollowUp(now, [3, 7]).map(({ step }) => step), [2]);
    leads.markSent(email.id, { step: 3, threadId: 't1', messageId: 'm3' });
    assert.deepEqual(leads.dueFollowUp(now + 365 * day, [3, 7]), []);
    assert.equal(leads.finishCompleted(now + 13 * day, [3, 7]), 0);
    assert.equal(leads.finishCompleted(now + 14 * day, [3, 7]), 1);
    assert.equal(leads.get(email.id).state, 'done');
  } finally {
    leads.close();
    await rm(dir, { recursive: true, force: true });
  }
});
