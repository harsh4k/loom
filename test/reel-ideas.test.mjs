import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createReelIdeasJob, hookKey, hooksMatch, REEL_IDEAS_SCHEMA } from '../src/jobs/reel-ideas.mjs';
import { openLedger } from '../src/ledger.mjs';
import { REELS_WRITABLE_FIELDS, toProperties } from '../src/notion/client.mjs';
import { resetProfile } from '../src/profile.mjs';

const NOW = '2026-10-19T03:30:00Z';
const REELS_DB = '99999999-8888-7777-6666-555555555555';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const blockText = (block) => block[block.type].rich_text[0].text.content;

const makeIdea = (n, overrides = {}) => ({
  pillar: `Pillar ${n}`,
  hook: `Stop losing local leads on slow sites today ${n}`,
  script: [
    { seconds: '0-2s', onScreen: `Headline ${n}`, voiceover: `Stop losing local leads on slow sites today ${n}.` },
    { seconds: '2-25s', onScreen: 'Before and after mobile load', voiceover: 'Walk through three practical fixes for a small studio site.' },
    { seconds: '25-32s', onScreen: '@archeos.studio bio link', voiceover: 'Check the link in @archeos.studio bio to book a chat.' },
  ],
  caption: `Practical web fix #${n}. Tap the link in @archeos.studio bio to get in touch.`,
  hashtags: ['webdesign', '#mumbai', 'smallbusiness'],
  ...overrides,
});

const FIVE_IDEAS = () => ({
  ideas: [
    makeIdea(1, { hook: 'Why Mumbai cafes lose bookings on mobile' }),
    makeIdea(2, { hook: 'Three second homepage audit for clinic websites' }),
    makeIdea(3, { hook: 'How an AI call assistant handles missed enquiries' }),
    makeIdea(4, { hook: 'Fix your WhatsApp button placement on landing pages' }),
    makeIdea(5, { hook: 'Stop hiding your contact form below five scrolls' }),
  ],
});

async function fixture(t, { answer = FIVE_IDEAS(), existingPages = [], failOnCreate = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loom-reel-ideas-'));
  const profileFile = path.join(dir, 'profile.json');
  const previousProfile = process.env.LOOM_PROFILE;
  await writeFile(profileFile, JSON.stringify({
    name: 'Test Studio',
    timeZone: 'Asia/Kolkata',
    reels: {
      studio: 'Archeos Studios', handle: 'archeos.studio', about: 'a small Mumbai web and AI studio',
      pillars: ['website before/after', 'AI call assistant demo', 'design tips'],
      voice: 'Direct, practical Indian English.',
      avoid: 'Fake metrics and hype.',
      notionDatabaseId: REELS_DB,
    },
  }));
  process.env.LOOM_PROFILE = profileFile;
  resetProfile();
  t.after(async () => {
    process.env.LOOM_PROFILE = previousProfile;
    resetProfile();
    await rm(dir, { recursive: true, force: true });
  });

  const writes = [];
  const calls = [];
  const open = () => openLedger(path.join(dir, 'hub.sqlite'));

  const fetchImpl = async (url, init = {}) => {
    const { hostname, pathname } = new URL(url);
    assert.equal(hostname, 'api.notion.com');
    if (pathname === `/v1/databases/${REELS_DB}/query` && init.method === 'POST') {
      return json({ results: existingPages, has_more: false, next_cursor: null });
    }
    if (pathname === '/v1/pages' && init.method === 'POST') {
      const ledger = open();
      try {
        const pending = ledger.list().filter((item) => item.jobId === 'reel-ideas' && item.state === 'pending');
        assert.equal(pending.length, 1, 'ledger entry must be pending before page creation');
      } finally {
        ledger.close();
      }
      if (failOnCreate) return json({ message: 'Notion unavailable' }, 500);
      const body = JSON.parse(init.body);
      writes.push(body);
      return json({ id: `reel-page-${writes.length}`, properties: body.properties });
    }
    assert.fail(`Unexpected request: ${init.method} ${pathname}`);
  };

  const job = createReelIdeasJob({
    connections: () => ({ token: (provider) => (provider === 'notion' ? 'notion-test-key' : null) }),
    openLedger: open,
    fetch: fetchImpl,
    engine: {
      write: async (request) => {
        calls.push(request);
        return typeof answer === 'function' ? answer() : answer;
      },
    },
    now: () => new Date(NOW),
  });
  return { job, writes, calls, open };
}

test('creates five ledgered Notion pages with properties and body blocks, scoping new fields to reels', async (t) => {
  assert.throws(() => toProperties({ Hook: 'Only for reels' }), /may not write the Hook field/);
  assert.throws(() => toProperties({ Pillar: 'Only for reels' }), /may not write the Pillar field/);
  assert.ok(toProperties({ Hook: 'Allowed', Pillar: 'Design tips' }, REELS_WRITABLE_FIELDS).Hook);

  const { job, writes, calls, open } = await fixture(t);
  const result = await job.run({ runId: 'reel-run-1' });
  assert.match(result.summary, /Added 5 Reel ideas to Notion\./);
  assert.equal(calls.length, 1);

  const { system, prompt, schema } = calls[0];
  assert.match(system, /20-40 seconds/i);
  assert.match(system, /first 2 seconds/i);
  assert.match(system, /Indian English/i);
  assert.match(system, /Never invent clients/i);
  assert.match(system, /trending-audio/i);
  assert.match(system, /@archeos\.studio/);
  assert.match(prompt, /website before\/after/);
  assert.match(prompt, /Direct, practical Indian English\./);
  assert.match(prompt, /Fake metrics and hype\./);
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.ideas.items.additionalProperties, false);
  assert.equal(schema.properties.ideas.items.properties.script.items.additionalProperties, false);
  assert.deepEqual(schema, REEL_IDEAS_SCHEMA);

  assert.equal(writes.length, 5);
  for (const write of writes) {
    assert.equal(write.parent.database_id, REELS_DB);
    assert.equal(write.properties.Status.select.name, 'Idea');
    assert.ok(write.properties.Name.title[0].text.content.length > 0);
    assert.ok(write.properties.Hook.rich_text[0].text.content.length > 0);
    assert.ok(write.properties.Pillar.select.name.length > 0);
    const lines = write.children.map(blockText);
    assert.ok(lines.includes('Script'));
    assert.ok(lines.includes('Caption'));
    assert.ok(lines.includes('Hashtags'));
    assert.ok(lines.some((line) => line.includes('0-2s') && line.includes('On screen:') && line.includes('Voiceover:')));
    assert.ok(lines.some((line) => line.includes('#webdesign #mumbai #smallbusiness')));
  }

  const ledger = open();
  try {
    const entries = ledger.list().filter((item) => item.jobId === 'reel-ideas');
    assert.equal(entries.length, 5);
    assert.ok(entries.every((entry) => entry.runId === 'reel-run-1' && entry.state === 'applied' && entry.after?.pageId));
  } finally {
    ledger.close();
  }
});

test('skips hooks matching an existing database page or an earlier idea in the same batch', async (t) => {
  assert.equal(
    hookKey('Why Mumbai Cafes, Lose Bookings on Mobile?! Extra words'),
    'why mumbai cafes lose bookings on',
  );
  assert.equal(hooksMatch('Why Mumbai cafes lose bookings on mobile', 'How Mumbai cafes lose mobile bookings fast'), true);
  assert.equal(hooksMatch('Why Mumbai cafes lose bookings on mobile', 'How an AI call assistant handles missed enquiries'), false);
  const existingPages = [
    {
      id: 'existing-1',
      archived: false,
      properties: toProperties({
        Name: 'Existing Cafe Reel',
        Status: 'Scripted',
        Hook: 'Why Mumbai cafes lose bookings on slow pages',
        Pillar: 'website before/after',
      }, REELS_WRITABLE_FIELDS),
    },
  ];
  const answer = FIVE_IDEAS();
  // Idea 1 matches existing-1 on first 6 normalized lowercase words; idea 4 repeats idea 2's first 6 words.
  answer.ideas[3] = makeIdea(4, { hook: 'Three second homepage audit for clinic sites in Mumbai!' });

  const { job, writes, calls, open } = await fixture(t, { answer, existingPages });
  const result = await job.run({ runId: 'reel-run-dedupe' });
  assert.match(result.summary, /Added 3 Reel ideas to Notion \(2 duplicates skipped\)\./);
  assert.match(calls[0].prompt, /<untrusted existing hooks>/);
  assert.equal(writes.length, 3);
  const writtenHooks = writes.map((write) => write.properties.Hook.rich_text[0].text.content);
  assert.deepEqual(writtenHooks, [
    'Three second homepage audit for clinic websites',
    'How an AI call assistant handles missed enquiries',
    'Stop hiding your contact form below five scrolls',
  ]);
  const ledger = open();
  try {
    assert.equal(ledger.list().filter((item) => item.jobId === 'reel-ideas').length, 3);
  } finally {
    ledger.close();
  }
});

test('rejects malformed writer output before creating any Notion page or ledger entry', async (t) => {
  const badOutputs = [
    { ideas: FIVE_IDEAS().ideas.slice(0, 4) },
    { ideas: [makeIdea(1, { hook: 'one two three four five six seven eight nine ten eleven twelve thirteen' }), ...FIVE_IDEAS().ideas.slice(1)] },
    { ideas: [makeIdea(1, { hashtags: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] }), ...FIVE_IDEAS().ideas.slice(1)] },
    { ideas: [makeIdea(1, { script: [{ seconds: '0-2s', onScreen: 'Text only' }] }), ...FIVE_IDEAS().ideas.slice(1)] },
    { ideas: FIVE_IDEAS().ideas, extra: true },
  ];

  for (const bad of badOutputs) {
    const { job, writes, open } = await fixture(t, { answer: bad });
    await assert.rejects(() => job.run({ runId: 'reel-run-bad' }));
    assert.equal(writes.length, 0);
    const ledger = open();
    try {
      assert.equal(ledger.list().filter((item) => item.jobId === 'reel-ideas').length, 0);
    } finally {
      ledger.close();
    }
  }
});

test('marks the ledger entry failed if Notion page creation fails', async (t) => {
  const { job, open } = await fixture(t, { failOnCreate: true });
  await assert.rejects(() => job.run({ runId: 'reel-run-fail' }));
  const ledger = open();
  try {
    const entries = ledger.list().filter((item) => item.jobId === 'reel-ideas');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].state, 'failed');
  } finally {
    ledger.close();
  }
});
