import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openSiteList, siteUrl } from '../src/sites.mjs';
import { createQueue } from '../src/queue.mjs';
import { createServer } from '../src/server.mjs';
import { openStore } from '../src/store.mjs';

async function tempDir(run) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loom-sites-list-'));
  try { return await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('a pasted address becomes a checkable https URL; local and odd ones are refused', () => {
  assert.equal(siteUrl('client-site.com'), 'https://client-site.com/');
  assert.equal(siteUrl(' http://shop.example/menu#top '), 'http://shop.example/menu');
  for (const bad of ['', 'localhost', 'http://127.0.0.1', '192.168.1.4', 'ftp://x.example', 'https://user:pw@x.example', 'nodot', 'http://printer.local']) {
    assert.equal(siteUrl(bad), null, bad);
  }
});

test('the list adds once, refuses junk and removes', async () => {
  await tempDir(async (dir) => {
    const list = openSiteList(path.join(dir, 'site-list.json'));
    const added = await list.add({ url: 'cafe.example', name: '  Cafe  ' });
    assert.deepEqual([added.url, added.name], ['https://cafe.example/', 'Cafe']);
    await assert.rejects(list.add({ url: 'https://cafe.example' }), /already being checked/);
    await assert.rejects(list.add({ url: 'localhost' }), /isn’t a web address/);
    assert.equal((await list.add({ url: 'shop.example' })).name, 'shop.example', 'the name defaults to the host');
    await list.remove('https://cafe.example/');
    assert.deepEqual(list.list().map((site) => site.url), ['https://shop.example/']);
    await assert.rejects(list.remove('https://nope.example/'), /isn’t in the list/);
  });
});

test('adding a site from the dashboard checks it straight away', async () => {
  await tempDir(async (dir) => {
    const store = openStore(path.join(dir, 'hub.sqlite'));
    let runs = 0;
    const queue = createQueue({ store, jobs: { 'site-checks': { run: async () => { runs++; return { summary: 'ok' }; } } } });
    const siteList = openSiteList(path.join(dir, 'site-list.json'));
    const app = await createServer({ store, queue, port: 0, hub: { jobIds: ['site-checks'], siteList } });
    const base = `http://127.0.0.1:${app.address.port}`;
    const post = (route, body, headers = {}) => fetch(`${base}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    try {
      assert.equal((await post('/api/sites', { url: 'cafe.example' }, { Origin: 'http://evil.example' })).status, 403);
      assert.equal((await post('/api/sites', { url: 'localhost' })).status, 400);
      const added = await (await post('/api/sites', { url: 'cafe.example', name: 'Cafe' })).json();
      assert.equal(added.checking, true);
      assert.deepEqual(added.sites.map((site) => site.name), ['Cafe']);
      for (let i = 0; i < 100 && runs === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(runs, 1, 'the check ran without waiting for 9 AM');
      for (let i = 0; i < 100 && store.findRun('site-checks', store.getSnapshot().runs[0].date).state !== 'succeeded'; i++) await new Promise((resolve) => setTimeout(resolve, 10));
      const second = await (await post('/api/sites', { url: 'shop.example' })).json();
      assert.equal(second.checking, true, 'a second site runs today’s check again');
      assert.deepEqual((await (await fetch(`${base}/api/sites`)).json()).sites.length, 2);
      assert.equal((await post('/api/sites/remove', { url: 'https://cafe.example/' })).status, 200);
      assert.equal((await (await fetch(`${base}/sites.js`)).status), 200);
    } finally { queue.destroy(); await app.close(); store.close(); }
  });
});
