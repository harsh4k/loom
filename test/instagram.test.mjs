import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openInbox } from '../src/inbox.mjs';
import { createInstagram } from '../src/instagram/graph.mjs';
import { createInstagramSenders } from '../src/instagram/senders.mjs';
import { createCommentRepliesJob } from '../src/jobs/comment-replies.mjs';
import { beatSpan, createReelEditJob, ffmpegArgs, textWindows, wrapText } from '../src/jobs/reel-edit.mjs';
import { createReelResearchJob, standouts } from '../src/jobs/reel-research.mjs';
import { categoryOf, createSavedIdeasJob, readSaves } from '../src/jobs/saved-ideas.mjs';
import { openLedger } from '../src/ledger.mjs';
import { resetProfile } from '../src/profile.mjs';

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const KEY = 'EAAGtestinstagramtoken0123456789abcdefghijklmnop';
const PARENT = '66666666-7777-8888-9999-000000000000';

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loom-instagram-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function withProfile(t, dir, reels) {
  const file = path.join(dir, 'profile.json');
  await writeFile(file, JSON.stringify({ timeZone: 'Asia/Kolkata', notion: { reportPageId: PARENT }, reels }));
  const previous = process.env.LOOM_PROFILE;
  process.env.LOOM_PROFILE = file;
  resetProfile();
  t.after(() => { process.env.LOOM_PROFILE = previous; resetProfile(); });
}

// A fake Graph API: one linked account, two reels, insights, a watched account, comments, and publishing.
function graph({ calls = [], publishStatus = 'FINISHED' } = {}) {
  return async (url, init = {}) => {
    const { hostname, pathname, searchParams } = new URL(url);
    calls.push(`${init.method ?? 'GET'} ${hostname}${pathname}`);
    if (hostname === 'api.notion.com') return json(pathname === '/v1/pages' ? { id: 'notion-page', url: 'https://notion.so/p' } : {});
    assert.equal(init.headers.Authorization, `OAuth ${KEY}`);
    if (hostname === 'rupload.facebook.com') {
      assert.equal(init.headers.offset, '0');
      assert.equal(init.headers.file_size, String(init.body.length));
      return json({ success: true });
    }
    if (pathname.endsWith('/me/accounts')) return json({ data: [{ id: 'page', instagram_business_account: { id: 'ig1', username: 'studio' } }] });
    if (pathname.endsWith('/ig1/media') && init.method === 'POST') {
      const form = new URLSearchParams(init.body);
      assert.equal(form.get('media_type'), 'REELS');
      assert.equal(form.get('upload_type'), 'resumable');
      return json({ id: 'container1', uri: 'https://rupload.facebook.com/ig-api-upload/v23.0/container1' });
    }
    if (pathname.endsWith('/container1')) return json({ status_code: publishStatus, status: publishStatus });
    if (pathname.endsWith('/ig1/media_publish')) return json({ id: 'media99' });
    if (pathname.endsWith('/ig1/media')) {
      return json({ data: [
        { id: 'r1', caption: 'Slow site? Here is the fix\nmore', media_product_type: 'REELS', permalink: 'https://instagram.com/reel/r1', timestamp: new Date().toISOString(), comments_count: 2 },
        { id: 'r2', caption: 'Plain update', media_product_type: 'REELS', permalink: 'https://instagram.com/reel/r2', timestamp: new Date().toISOString(), comments_count: 0 },
        { id: 'r3', caption: 'Another', media_product_type: 'REELS', permalink: 'https://instagram.com/reel/r3', timestamp: new Date().toISOString(), comments_count: 0 },
      ] });
    }
    if (pathname.endsWith('/insights')) {
      const views = { r1: 9000, r2: 1000, r3: 1200 }[pathname.split('/').at(-2)];
      return json({ data: [{ name: 'views', values: [{ value: views }] }, { name: 'reach', values: [{ value: views / 2 }] }] });
    }
    if (pathname.endsWith('/ig1') && searchParams.get('fields')?.startsWith('business_discovery')) {
      return json({ business_discovery: { username: 'rival', followers_count: 5000, media: { data: [
        { caption: 'Big hook', like_count: 900, comments_count: 50, media_product_type: 'REELS', permalink: 'https://instagram.com/reel/x1' },
        { caption: 'Small', like_count: 100, comments_count: 5, media_product_type: 'REELS', permalink: 'https://instagram.com/reel/x2' },
        { caption: 'Small too', like_count: 120, comments_count: 4, media_product_type: 'REELS', permalink: 'https://instagram.com/reel/x3' },
      ] } } });
    }
    if (pathname.endsWith('/r1/comments')) {
      return json({ data: [
        { id: 'c1', text: 'How much for a website like this?', username: 'cafe_owner', timestamp: new Date().toISOString() },
        { id: 'c2', text: 'Check my page for cheap followers https://spam.example', username: 'spammer', timestamp: new Date().toISOString() },
        { id: 'c3', text: 'Thanks!', username: 'studio', timestamp: new Date().toISOString() },
      ] });
    }
    if (pathname.endsWith('/c1/replies')) return json({ id: 'reply1' });
    assert.fail(`Unexpected request ${pathname}`);
  };
}

test('publishing a reel uploads the local file to Meta, waits for processing, then publishes once', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'reel.mp4');
  await writeFile(file, Buffer.alloc(1234));
  const calls = [];
  const instagram = createInstagram({ token: KEY, fetch: graph({ calls }), pollMs: 1 });
  assert.deepEqual(await instagram.publishReel({ file, caption: 'Hello' }), { mediaId: 'media99', containerId: 'container1' });
  assert.deepEqual(calls.filter((call) => call.startsWith('POST')).map((call) => call.split('/').slice(-1)[0]), ['media', 'container1', 'media_publish']);
  const failing = createInstagram({ token: KEY, fetch: graph({ publishStatus: 'ERROR' }), pollMs: 1 });
  await assert.rejects(failing.publishReel({ file, caption: 'x' }), /couldn’t process the video/);
});

test('saved posts are read from any export layout, deduplicated and filed by collection or owner', () => {
  const saves = readSaves([
    { json: { saved_saved_media: [
      { title: 'agent.builder', string_map_data: { 'Saved on': { href: 'https://www.instagram.com/p/AAA/', timestamp: 1_700_000_000 } } },
      { title: 'fontsinuse', string_map_data: { 'Saved on': { href: 'https://www.instagram.com/reel/BBB/', timestamp: 1_700_000_100 } } },
      { title: 'random.person', string_map_data: { 'Saved on': { href: 'https://www.instagram.com/p/CCC/', timestamp: 1_700_000_200 } } },
    ] } },
    { json: { saved_saved_collections: [
      { title: 'Collection', string_map_data: { Name: { value: 'Reel hooks' } } },
      { string_map_data: { Name: { value: 'random.person', href: 'https://www.instagram.com/p/CCC/' }, 'Added Time': { timestamp: 1_700_000_200 } } },
    ] } },
  ]);
  assert.deepEqual(saves.map((save) => save.id), ['CCC', 'BBB', 'AAA']);
  assert.deepEqual(saves.map(categoryOf), ['Content', 'Design', 'Automation']);
});

test('the saved-ideas job writes one Notion page and adds only new saves next time', async (t) => {
  const dir = await tempDir(t);
  const exportDir = path.join(dir, 'export', 'your_instagram_activity', 'saved');
  await mkdir(exportDir, { recursive: true });
  await writeFile(path.join(exportDir, 'saved_posts.json'), JSON.stringify({ saved_saved_media: [
    { title: 'n8n.io', string_map_data: { 'Saved on': { href: 'https://www.instagram.com/p/AAA/', timestamp: 1_700_000_000 } } },
  ] }));
  await withProfile(t, dir, { savedExportDir: path.join(dir, 'export') });
  const pages = [];
  const fetch = async (url, init) => { pages.push(JSON.parse(init.body)); return json({ id: 'page1', url: 'https://notion.so/page1' }); };
  const job = createSavedIdeasJob({ connections: () => ({ token: () => 'notion-key' }), openLedger: () => openLedger(path.join(dir, 'hub.sqlite')), stateFile: path.join(dir, 'saved.json'), fetch });
  assert.match((await job.run({ runId: 'r' })).summary, /Filed 1 saved posts in Notion: 1 automation/);
  assert.equal(pages[0].parent.page_id, PARENT);
  assert.match(JSON.stringify(pages[0].children), /@n8n\.io/);
  assert.equal((await job.run({ runId: 'r2' })).summary, 'No new saved posts since the last import.');
});

test('standouts are reels at least twice their account’s median', () => {
  const reels = [{ v: 100 }, { v: 120 }, { v: 110 }, { v: 400 }];
  assert.deepEqual(standouts(reels, (reel) => reel.v).map(({ reel }) => reel.v), [400]);
  assert.deepEqual(standouts([{ v: 0 }], (reel) => reel.v), []);
});

test('reel research reads insights and watched accounts, drops invented numbers, and leaves a brief for reel ideas', async (t) => {
  const dir = await tempDir(t);
  await withProfile(t, dir, { watchAccounts: ['rival'] });
  const stateFile = path.join(dir, 'research.json');
  const engine = { write: async ({ prompt }) => {
    assert.match(prompt, /Slow site\? Here is the fix/);
    return { standouts: [{ link: 'https://instagram.com/reel/r1', why: 'A direct question hook.' }, { link: 'https://instagram.com/reel/made-up', why: 'x' }], patterns: ['Open with a question.', 'Got 50000 views.'] };
  } };
  const job = createReelResearchJob({
    connections: () => ({ token: (provider) => (provider === 'instagram' ? KEY : 'notion-key') }),
    openLedger: () => openLedger(path.join(dir, 'hub.sqlite')), engine, stateFile, fetch: graph(),
  });
  assert.match((await job.run({ runId: 'r' })).summary, /3 of your reels, 1 watched account, 2 standouts/);
  const brief = JSON.parse(await readFile(stateFile, 'utf8'));
  assert.deepEqual(brief.patterns, ['Open with a question.']);
  assert.deepEqual(brief.hooks, ['Slow site? Here is the fix', 'Big hook']);
  assert.match((await job.run({ runId: 'r2' })).summary, /already in Notion/);
});

test('reel edit timing, text wrapping and the ffmpeg graph', () => {
  assert.deepEqual(beatSpan('25-32s'), { start: 25, end: 32 });
  assert.equal(beatSpan('3s'), null);
  assert.equal(wrapText('Your site loses customers at night'), 'Your site loses\ncustomers at night');
  const script = [{ seconds: '0-2s', onScreen: 'One' }, { seconds: '2-5s', onScreen: 'Two' }];
  assert.deepEqual(textWindows(script, [3, 4]), [{ text: 'One', start: 0, end: 3 }, { text: 'Two', start: 3, end: 7 }]);
  assert.deepEqual(textWindows(script, [10]), [{ text: 'One', start: 0, end: 2 }, { text: 'Two', start: 2, end: 5 }]);
  const args = ffmpegArgs({
    clips: [{ file: 'C:\\f\\1.mp4', hasAudio: true, duration: 3 }, { file: 'C:\\f\\2.mov', hasAudio: false, duration: 4 }],
    music: 'C:\\f\\music.mp3', windows: textWindows(script, [3, 4]), textFiles: ['C:\\t\\0.txt', 'C:\\t\\1.txt'], output: 'out.mp4',
  });
  const graphText = args[args.indexOf('-filter_complex') + 1];
  assert.match(graphText, /\[2:a\]aresample/, 'the silent clip gets the generated silence input');
  assert.match(graphText, /concat=n=2:v=1:a=1/);
  assert.match(graphText, /textfile='C\\:\/t\/0\.txt'/);
  assert.match(graphText, /\[3:a\]volume=0\.12\[bed\]/);
  assert.ok(args.includes('[mixed]'));
});

test('reel edit cuts a folder once its clips settle, puts it in the Inbox, and skips posted folders', async (t) => {
  const dir = await tempDir(t);
  const footage = path.join(dir, 'footage');
  const ready = path.join(footage, '2026-11-30-hook');
  const posted = path.join(footage, '2026-11-23-old');
  for (const folder of [ready, posted]) {
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'reel.json'), JSON.stringify({ pageId: 'p1', hook: 'Hook', script: [{ seconds: '0-2s', onScreen: 'Hi' }], caption: 'Cap', hashtags: ['#a'] }));
    await writeFile(path.join(folder, '1.mp4'), 'x');
  }
  await writeFile(path.join(posted, 'posted.json'), '{}');
  const old = new Date(Date.now() - 10 * 60_000);
  for (const name of ['reel.json', '1.mp4']) await utimes(path.join(ready, name), old, old);
  const commands = [];
  const run = async (command, args) => {
    commands.push(command);
    if (command === 'ffprobe') return { code: 0, output: JSON.stringify({ format: { duration: '2.0' }, streams: [{ codec_type: 'video' }] }) };
    await writeFile(args.at(-1), 'video');
    return { code: 0, output: '' };
  };
  const dbPath = path.join(dir, 'hub.sqlite');
  const job = createReelEditJob({ openInbox: () => openInbox(dbPath), run, profile: () => ({ reels: { footageDir: footage, musicFile: '' } }) });
  assert.match((await job.run({ runId: 'r' })).summary, /1 reel cut/);
  assert.deepEqual(commands, ['ffprobe', 'ffmpeg']);
  assert.equal(await readFile(path.join(ready, 'reel.mp4'), 'utf8'), 'video');
  assert.equal((await job.run({ runId: 'r2' })).summary, 'No new footage to cut.', 'the same clips are not cut twice');
  const inbox = openInbox(dbPath);
  try {
    const [item] = inbox.list();
    assert.equal(item.kind, 'instagram-reel');
    assert.equal(item.body, 'Cap\n\n#a');
  } finally { inbox.close(); }
});

test('comment replies start quietly, then draft replies to new real comments and skip spam and your own', async (t) => {
  const dir = await tempDir(t);
  await withProfile(t, dir, { studio: 'Test Studio' });
  const dbPath = path.join(dir, 'hub.sqlite');
  const stateFile = path.join(dir, 'comments.json');
  const prompts = [];
  const engine = { write: async ({ prompt }) => { prompts.push(prompt); return { reply: 'Thanks! DM us and we’ll share details.', skip: false }; } };
  const make = () => createCommentRepliesJob({ connections: () => ({ token: () => KEY }), engine, openInbox: () => openInbox(dbPath), stateFile, fetch: graph() });
  assert.match((await make().run({ runId: 'r1' })).summary, /Started watching comments/);
  await writeFile(stateFile, JSON.stringify({ startedAt: '2026-01-01T00:00:00Z', seen: [] }));
  assert.match((await make().run({ runId: 'r2' })).summary, /1 reply waiting for you in the Inbox, 1 skipped/);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /How much for a website/);
  const inbox = openInbox(dbPath);
  try { assert.deepEqual(inbox.list().map((item) => [item.kind, item.meta.commentId]), [['instagram-reply', 'c1']]); }
  finally { inbox.close(); }
  assert.match((await make().run({ runId: 'r3' })).summary, /No new comments/);
});

test('approved reels and replies are posted once, recorded in the change log, and the folder is marked posted', async (t) => {
  const dir = await tempDir(t);
  const folder = path.join(dir, '2026-11-30-hook');
  await mkdir(folder);
  await writeFile(path.join(folder, 'reel.mp4'), Buffer.alloc(10));
  const dbPath = path.join(dir, 'hub.sqlite');
  const senders = createInstagramSenders({ connections: () => ({ token: (provider) => (provider === 'instagram' ? KEY : null) }), openLedger: () => openLedger(dbPath), fetch: graph() });
  const realSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn) => realSetTimeout(fn, 0));
  assert.match((await senders['instagram-reel']({ meta: { file: path.join(folder, 'reel.mp4'), folder, hook: 'Hook', pageId: null }, body: 'Caption', jobId: 'reel-edit', runId: 'r' })).summary, /media99/);
  assert.equal(JSON.parse(await readFile(path.join(folder, 'posted.json'), 'utf8')).mediaId, 'media99');
  assert.match((await senders['instagram-reply']({ meta: { commentId: 'c1', username: 'cafe_owner' }, body: 'Thanks!' })).summary, /Replied to @cafe_owner/);
  const ledger = openLedger(dbPath);
  try { assert.deepEqual(ledger.list().map((change) => [change.target, change.state]).sort(), [['instagram-post', 'applied'], ['instagram-reply', 'applied']]); }
  finally { ledger.close(); }
});

test('each new reel idea gets a footage folder with its script and shot list, never overwritten', async (t) => {
  const { makeReelFolder } = await import('../src/jobs/reel-ideas.mjs');
  const dir = await tempDir(t);
  const idea = { hook: 'Your café loses calls at 9 PM!', script: [{ seconds: '0-2s', onScreen: 'Missed call', voiceover: 'Ring ring' }], caption: 'Cap', hashtags: ['web design'] };
  const folder = await makeReelFolder(dir, '2026-11-30', idea, 'page-1');
  assert.equal(path.basename(folder), '2026-11-30-your-cafe-loses-calls-at-9-pm');
  assert.deepEqual(JSON.parse(await readFile(path.join(folder, 'reel.json'), 'utf8')).hashtags, ['#webdesign']);
  await writeFile(path.join(folder, 'reel.json'), '{"edited":true}');
  await makeReelFolder(dir, '2026-11-30', idea, 'page-1');
  assert.equal(await readFile(path.join(folder, 'reel.json'), 'utf8'), '{"edited":true}');
  assert.match(await readFile(path.join(folder, 'shot-list.txt'), 'utf8'), /1\. 0-2s {2}On screen: Missed call/);
});
