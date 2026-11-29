// Imports Instagram saved posts from the official data export (Accounts Centre > Your information >
// Download your information, JSON) and files them in Notion as automation, design and content ideas.
// The export is the only way to read saves: the Graph API has no saved-posts endpoint, and the hub
// never scrapes Instagram.
import { readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { localDate } from '../dates.mjs';
import { createNotion, reportPageId } from '../notion/client.mjs';
import { getProfile } from '../profile.mjs';
import { reportBlock } from './loom-report.mjs';

const JOB_ID = 'saved-ideas';
const TARGET = 'notion-saved-ideas';
const POST_URL = /^https:\/\/(?:www\.)?instagram\.com\/(?:[A-Za-z0-9._]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/;
const CATEGORIES = [
  ['Automation', /automat|agent|\bai\b|ai[._]|gpt|claude|llm|n8n|zapier|workflow|prompt|cursor|code|dev|tech|saas|startup|tool/i],
  ['Design', /design|\bui\b|ux|web|font|type|color|colour|figma|framer|brand|logo|motion|3d|layout|portfolio|creative|studio/i],
  ['Content', /content|reel|video|edit|hook|creator|camera|film|caption|growth|marketing|viral|instagram|youtube/i],
];

// Finds every saved post in the export, wherever Instagram put it, with its owner and collection.
export function readSaves(files) {
  const saves = new Map();
  for (const { json } of files) {
    let collection = '';
    const visit = (value, owner) => {
      if (Array.isArray(value)) { for (const item of value) visit(item, owner); return; }
      if (!value || typeof value !== 'object') return;
      const map = value.string_map_data ?? {};
      if (value.title === 'Collection' && map.Name?.value) collection = String(map.Name.value);
      const here = typeof value.title === 'string' && value.title && value.title !== 'Collection' ? value.title : (map.Name?.value ?? owner);
      for (const entry of Object.values(map)) {
        const match = POST_URL.exec(String(entry?.href ?? ''));
        if (!match) continue;
        const id = match[1];
        const prior = saves.get(id);
        saves.set(id, {
          id, url: `https://www.instagram.com/p/${id}/`, owner: String(here ?? prior?.owner ?? '').replace(/^@/, '').slice(0, 60),
          collection: collection || prior?.collection || '', savedAt: Number(entry.timestamp ?? prior?.savedAt ?? 0),
        });
      }
      for (const child of Object.values(value)) if (child && typeof child === 'object') visit(child, here);
    };
    visit(json, '');
  }
  return [...saves.values()].sort((a, b) => b.savedAt - a.savedAt);
}

export function categoryOf(save) {
  for (const text of [save.collection, save.owner]) {
    for (const [name, pattern] of CATEGORIES) if (text && pattern.test(text)) return name;
  }
  return 'Unsorted';
}

async function exportFiles(folder) {
  const found = [];
  const walk = async (dir, depth) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 4) await walk(full, depth + 1);
      else if (entry.isFile() && /^saved_(posts|collections)(_\d+)?\.json$/i.test(entry.name) && (await stat(full)).size < 50_000_000) {
        found.push({ file: full, json: JSON.parse(await readFile(full, 'utf8')) });
      }
    }
  };
  await walk(folder, 0);
  return found;
}

export function createSavedIdeasJob({ connections, openLedger, stateFile, fetch: fetchImpl = fetch, now = () => new Date() }) {
  // Post ids already filed, so the next import adds only new saves.
  async function readSeen() {
    try { return new Set(JSON.parse(await readFile(stateFile, 'utf8')).seen ?? []); }
    catch (error) { if (error.code === 'ENOENT') return new Set(); throw error; }
  }
  async function writeSeen(seen) {
    await writeFile(`${stateFile}.tmp`, JSON.stringify({ seen: [...seen] }), { mode: 0o600 });
    await rename(`${stateFile}.tmp`, stateFile);
  }

  async function run({ runId, report = () => {}, signal } = {}) {
    const notionKey = connections().token('notion');
    if (!notionKey) return { summary: 'Skipped: Notion isn’t connected yet. Add your Notion key on the Accounts page.' };
    const { reels, timeZone } = getProfile();
    if (!reels.savedExportDir) return { summary: 'Set reels.savedExportDir in config/profile.json to the unzipped Instagram export folder.' };
    let files;
    try { files = await exportFiles(reels.savedExportDir); }
    catch (error) { if (error.code === 'ENOENT') return { summary: `The export folder ${reels.savedExportDir} doesn’t exist yet.` }; throw error; }
    if (!files.length) return { summary: 'No saved_posts.json in the export folder. Download your information from Instagram as JSON and unzip it there.' };

    const ledger = openLedger();
    try {
      const seen = await readSeen();
      const saves = readSaves(files).filter((save) => !seen.has(save.id));
      if (!saves.length) return { summary: 'No new saved posts since the last import.' };
      report(`Filing ${saves.length} saved posts.`);
      const groups = new Map();
      for (const save of saves) groups.set(categoryOf(save), [...(groups.get(categoryOf(save)) ?? []), save]);
      const blocks = [];
      for (const [name] of [...CATEGORIES, ['Unsorted']]) {
        const items = groups.get(name);
        if (!items) continue;
        blocks.push(reportBlock('heading_2', `${name} (${items.length})`));
        for (const save of items) {
          const label = `@${save.owner || 'unknown'}${save.collection ? ` · ${save.collection}` : ''}${save.savedAt ? ` · saved ${new Date(save.savedAt * 1000).toISOString().slice(0, 10)}` : ''}`;
          const block = reportBlock('bulleted_list_item', `${label} · `);
          block.bulleted_list_item.rich_text.push({ type: 'text', text: { content: save.url, link: { url: save.url } } });
          blocks.push(block);
        }
      }
      const date = localDate(now(), timeZone);
      const notion = createNotion({ token: notionKey, databaseId: null, fetch: fetchImpl });
      const change = ledger.begin({ runId: runId ?? `manual-${date}`, jobId: JOB_ID, target: TARGET, targetId: `import:${date}:${saves.length}`, field: 'page', label: `Saved ideas: ${saves.length} posts`, before: null, after: { count: saves.length } });
      try {
        const page = await notion.createChildPage(reportPageId(), `Saved ideas, imported ${date}`, blocks.slice(0, 100), { signal });
        for (let start = 100; start < blocks.length; start += 100) await notion.appendChildren(page.id, blocks.slice(start, start + 100), { signal });
        ledger.applied(change.id, { after: { count: saves.length, pageId: page.id, url: page.url } });
      } catch (error) { ledger.failed(change.id, error.message); throw error; }
      for (const save of saves) seen.add(save.id);
      await writeSeen(seen);
      const counts = [...groups].map(([name, items]) => `${items.length} ${name.toLowerCase()}`).join(', ');
      return { summary: `Filed ${saves.length} saved posts in Notion: ${counts}.` };
    } finally { ledger.close(); }
  }
  return { run };
}
