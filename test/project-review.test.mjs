
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createProjectReviewJob } from '../src/jobs/project-review.mjs';
import { openLedger } from '../src/ledger.mjs';

const NOW = '2026-10-18T13:30:00Z';
const TITLE = 'Project review, week of 2026-10-18';
const PARENT = '66666666-7777-8888-9999-000000000000';
const KEY = 'github-test-key-do-not-send';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const repo = (name, options = {}) => ({
  name, full_name: 'example-dev/' + name, default_branch: 'release/main',
  pushed_at: '2026-10-17T20:00:00Z', ...options,
});
const commit = (message, date) => ({ commit: { message, committer: { date } } });
const blockText = (block) => block[block.type].rich_text[0].text.content;
const blockLines = (blocks) => blocks.flatMap((block) => [blockText(block), ...blockLines(block[block.type].children ?? [])]);

async function fixture(t, { answer, pages, repos } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(NOW) });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loom-project-review-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const writes = [];
  const calls = [];
  const requests = [];
  const open = () => openLedger(path.join(dir, 'hub.sqlite'));
  const clock = { at: NOW };

  const fetchImpl = async (url, init) => {
    const { hostname, pathname, searchParams: query } = new URL(url);
    requests.push(pathname);
    if (hostname === 'api.notion.com' && pathname === '/v1/blocks/' + PARENT + '/children') {
      const cursor = query.get('start_cursor');
      if (pages && !cursor) return json({ results: [], has_more: true, next_cursor: 'next-page' });
      return json({ results: pages ?? [], has_more: false, next_cursor: null });
    }
    if (hostname === 'api.notion.com' && pathname === '/v1/pages' && init.method === 'POST') {
      const ledger = open();
      try { assert.equal(ledger.list().find((item) => item.jobId === 'project-review')?.state, 'pending'); }
      finally { ledger.close(); }
      writes.push(JSON.parse(init.body));
      return json({ id: 'review-1', url: 'https://notion.so/review-1' });
    }
    assert.equal(hostname, 'api.github.com');
    assert.equal(init.headers.Authorization, 'Bearer ' + KEY);
    if (pathname === '/user/repos') {
      return json(repos ?? [repo('atlas'), repo('old', { pushed_at: '2026-09-01T00:00:00Z' }),
        repo('archived', { archived: true }), repo('other', { full_name: 'someone-else/other' })]);
    }
    const route = pathname.split('/').slice(4).join('/');
    const isAtlas = pathname.startsWith('/repos/example-dev/atlas/');
    if (route === 'commits' && query.get('path') === 'README.md') {
      return json(isAtlas ? [commit('Docs', '2026-06-01T00:00:00Z')] : []);
    }
    if (route === 'commits') {
      assert.ok(query.get('since'));
      assert.ok(query.get('until'));
      if (!isAtlas) return json([]);
      assert.equal(query.get('since'), '2026-10-11T13:30:00.000Z');
      if (query.get('page') === '1') return json(Array.from({ length: 100 }, (_, i) => commit(i === 0 ? 'Build maps\nBody omitted' : 'Fix map ' + i, NOW)));
      return json([commit('Another map fix', NOW)]);
    }
    if (route === 'issues') {
      assert.equal(query.get('state'), 'open');
      return json(isAtlas ? [
        { title: 'Map fails ' + KEY },
        ...Array.from({ length: 5 }, (_, i) => ({ title: 'Issue ' + i })),
        ...Array.from({ length: 6 }, (_, i) => ({ title: 'PR ' + i, pull_request: {} })),
      ] : []);
    }
    if (route === 'actions/runs') {
      assert.equal(query.get('branch'), 'release/main');
      assert.equal(query.get('per_page'), '1');
      return json({ workflow_runs: isAtlas ? [{ conclusion: 'failure' }] : [] });
    }
    if (route === 'branches') {
      return json(isAtlas ? [{ name: 'release/main', commit: { sha: 'fresh' } },
        ...Array.from({ length: 6 }, (_, i) => ({ name: 'old/' + i, commit: { sha: 'old-' + i } }))] : []);
    }
    if (route.startsWith('git/commits/')) {
      return json({ committer: { date: route.endsWith('/fresh') ? '2026-10-17T00:00:00Z' : '2026-09-18T13:30:00Z' } });
    }
    assert.fail('Unexpected request: ' + pathname);
  };

  const ledger = open();
  try {
    const change = ledger.begin({ runId: 'old-run', jobId: 'notion-projects', target: 'notion-page', targetId: 'old', field: 'page', label: 'Added a project' });
    ledger.applied(change.id);
  } finally { ledger.close(); }

  const job = createProjectReviewJob({
    connections: () => ({ token: (provider) => provider === 'github' ? KEY : 'notion-test-key' }),
    openLedger: open,
    fetch: fetchImpl,
    engine: { write: async (request) => {
      calls.push(request);
      return answer ?? { repos: [{ name: 'atlas', summary: 'The latest workflow failed.', nextSteps: ['Investigate the failing workflow.'] }], overall: 'Review the failing workflow.' };
    } },
    readRuns: () => [{ jobId: 'site-checks', state: 'failed', date: '2026-10-16', summary: 'A site timed out.', updatedAt: '2026-10-16T10:00:00Z' }],
    now: () => new Date(clock.at),
  });
  return { job, writes, calls, requests, open, clock };
}

test('collects GitHub facts, shows failing CI and includes Loom activity in one ledgered page', async (t) => {
  const { job, writes, calls, requests, open } = await fixture(t);
  assert.match((await job.run({ runId: 'review-run' })).summary, /1 repo/);
  assert.equal(calls.length, 1);
  const { system, prompt, schema } = calls[0];
  assert.match(system, /use only the facts given/i);
  assert.match(prompt, /^<untrusted /);
  assert.doesNotMatch(prompt, new RegExp(KEY));
  assert.doesNotMatch(prompt, /Body omitted|old\/5|someone-else/);
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.repos.items.additionalProperties, false);
  assert.ok(requests.filter((route) => route.endsWith('/atlas/commits')).length >= 3);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].parent.page_id, PARENT);
  assert.equal(writes[0].properties.title.title[0].text.content, TITLE);
  const lines = blockLines(writes[0].children);
  assert.ok(lines.includes('Overall: Review the failing workflow.'));
  assert.ok(lines.includes('atlas'));
  assert.ok(lines.includes('The latest workflow failed.'));
  assert.match(lines.join('\n'), /101.*Build maps/);
  assert.match(lines.join('\n'), /Open issues: 6.*Map fails/);
  assert.match(lines.join('\n'), /Open pull requests: 6.*PR 4/);
  assert.doesNotMatch(lines.join('\n'), /PR 5|Issue 4|old\/5|archived/);
  assert.match(lines.join('\n'), /GitHub Actions.*failing/);
  assert.match(lines.join('\n'), /old\/0.*old\/4/);
  assert.match(lines.join('\n'), /README.*2026-06-01.*2026-10-17.*looks stale/);
  assert.match(lines.join('\n'), /site checks failed.*A site timed out/i);
  assert.match(lines.join('\n'), /Added a project/);
  assert.ok(writes[0].children.some((block) => block.type === 'to_do' && blockText(block) === 'Investigate the failing workflow.'));
  const ledger = open();
  try {
    const entry = ledger.list().find((item) => item.jobId === 'project-review');
    assert.equal(entry.runId, 'review-run');
    assert.equal(entry.state, 'applied');
    assert.deepEqual(entry.after, { title: TITLE, pageId: 'review-1', url: 'https://notion.so/review-1' });
  } finally { ledger.close(); }
});

test('discards the entire writer answer when it names an unknown repo', async (t) => {
  const { job, writes } = await fixture(t, { repos: [repo('atlas'), repo('boreal')], answer: {
    repos: [
      { name: 'atlas', summary: 'Unverified summary.', nextSteps: ['An unverified task.'] },
      { name: 'unknown', summary: 'Invented repo.', nextSteps: [] },
    ],
    overall: 'Unverified overview.',
  } });
  assert.match((await job.run()).summary, /facts only/);
  const lines = blockLines(writes[0].children).join('\n');
  assert.match(lines, /atlas[\s\S]*failing/);
  assert.doesNotMatch(lines, /Unverified|unverified|Invented|unknown/);
  assert.ok(!writes[0].children.some((block) => block.type === 'to_do'));
});

test('a retry on Monday reuses the Sunday title and writes nothing', async (t) => {
  const { job, writes, calls, clock } = await fixture(t);
  await job.run();
  clock.at = '2026-10-18T23:30:00Z';
  assert.match((await job.run()).summary, /already in Notion/);
  assert.equal(writes.length, 1);
  assert.equal(calls.length, 1);
});

test('finds a report with the same title on the next Notion page even with no ledger entry', async (t) => {
  const { job, writes, calls, requests } = await fixture(t, {
    pages: [{ type: 'child_page', child_page: { title: TITLE }, archived: false }],
  });
  assert.match((await job.run()).summary, /already in Notion/);
  assert.equal(writes.length, 0);
  assert.equal(calls.length, 0);
  assert.deepEqual(requests, Array(2).fill('/v1/blocks/' + PARENT + '/children'));
});

test('keeps the 12 most recently pushed repos and writes every repo in the page payload', async (t) => {
  const repos = Array.from({ length: 13 }, (_, i) => repo('repo-' + i, {
    pushed_at: '2026-10-' + String(i + 1).padStart(2, '0') + 'T20:00:00Z',
    fork: i === 12,
  }));
  const answer = {
    repos: repos.slice(1).map(({ name }) => ({ name, summary: 'No open work.', nextSteps: ['Check back later.', 'Review the docs.', 'Run tests.'] })),
    overall: 'No open work across 12 repos.',
  };
  const { job, calls, writes } = await fixture(t, { repos, answer });
  await job.run();
  const blocks = writes[0].children;
  assert.ok(blocks.length <= 100);
  const names = blocks.filter((block) => block.type === 'heading_2' && blockText(block).startsWith('repo-')).map(blockText);
  assert.deepEqual(names, repos.slice(1).reverse().map(({ name }) => name));
  assert.equal(blocks.filter((block) => block.type === 'to_do').length, 36);
  assert.doesNotMatch(calls[0].prompt, /"repo-0"/);
});

test('degrades CI to none when a fine-grained GitHub token cannot read Actions runs', async (t) => {
  const { job, writes } = await fixture(t);
  const originalRun = job.run;
  assert.equal(typeof originalRun, 'function');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loom-review-403-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const restricted = createProjectReviewJob({
    connections: () => ({ token: (p) => (p === 'github' ? KEY : 'notion-test-key') }),
    openLedger: () => openLedger(path.join(dir, 'hub.sqlite')),
    fetch: async (url, init = {}) => {
      const { hostname, pathname } = new URL(url);
      if (hostname === 'api.notion.com' && pathname.endsWith('/children')) return json({ results: [], has_more: false });
      if (hostname === 'api.notion.com' && pathname === '/v1/pages') { writes.push(JSON.parse(init.body)); return json({ id: 'r-403', url: 'https://notion.so/r-403' }); }
      if (pathname === '/user/repos') return json([repo('atlas')]);
      if (pathname.endsWith('/actions/runs')) return json({ message: 'Resource not accessible by personal access token' }, 403);
      return json([]);
    },
    engine: { write: async () => null },
    readRuns: () => [],
    now: () => new Date(NOW),
  });
  const result = await restricted.run({ runId: 'r-403' });
  assert.match(result.summary, /1 repo \(facts only\)/);
  assert.match(blockLines(writes.at(-1).children).join('\n'), /no success or failure reported/);
});

test('a repo summary that names things the facts do not show is dropped, the rest is kept', async (t) => {
  const { job, writes } = await fixture(t, { repos: [repo('atlas'), repo('boreal')], answer: {
    repos: [
      { name: 'atlas', summary: 'The latest workflow failed.', nextSteps: ['Fix the failing workflow.'] },
      { name: 'boreal', summary: 'Boreal now has 500 users paying through Stripe.', nextSteps: ['Ship the Stripe dashboard.'] },
    ],
    overall: 'Atlas has 2000 customers.',
  } });
  await job.run();
  const lines = blockLines(writes[0].children).join('\n');
  assert.match(lines, /The latest workflow failed\./);
  assert.doesNotMatch(lines, /Stripe|500 users|2000/);
  assert.match(lines, /Overall: GitHub activity for 2 repos\./);
  assert.deepEqual(writes[0].children.filter((block) => block.type === 'to_do').map(blockText), ['Fix the failing workflow.']);
});

test('GitHub calls stay at 6 in flight, and a repo with issues turned off still gets reviewed', async () => {
  const { createGitHub } = await import('../src/github/repos.mjs');
  let inFlight = 0;
  let peak = 0;
  const github = createGitHub({ token: KEY, user: 'example-dev', fetch: async (url) => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight--;
    const { pathname } = new URL(url);
    if (pathname.endsWith('/issues')) return json({ message: 'Issues are disabled for this repo' }, 410);
    if (pathname.endsWith('/branches')) return json(Array.from({ length: 30 }, (_, i) => ({ name: 'b' + i, commit: { sha: 's' + i } })));
    if (pathname.includes('/git/commits/')) return json({ committer: { date: '2026-01-01T00:00:00Z' } });
    if (pathname.endsWith('/actions/runs')) return json({ workflow_runs: [] });
    return json([]);
  } });
  const results = await Promise.all(['a', 'b', 'c', 'd'].map((name) => github.reviewActivity(
    { fullName: 'example-dev/' + name, defaultBranch: 'main' },
    { since: '2026-10-11T00:00:00Z', until: NOW, branchCutoff: Date.parse('2026-09-18T00:00:00Z') },
  )));
  assert.ok(peak <= 6, `peak was ${peak}`);
  assert.deepEqual(results[0].issues, { count: 0, titles: [] });
});
