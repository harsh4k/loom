
import { AUTOMATIONS } from '../automations.mjs';

export const DAY = 24 * 60 * 60 * 1000;
export const STALE_README_DAYS = 90;
export const day = (iso) => String(iso ?? '').slice(0, 10);

export function reportBlock(type, content, fields = {}) {
  const rich_text = [{ type: 'text', text: { content: String(content).slice(0, 2000).toWellFormed() } }];
  return { object: 'block', type, [type]: { rich_text, ...fields } };
}

const heading = (content) => reportBlock('heading_2', content);
const bullet = (content) => reportBlock('bulleted_list_item', content);
const para = (content) => reportBlock('paragraph', content);

export function readmeStatus(repo, changed, user) {
  if (repo.name.toLowerCase() === user.toLowerCase()) return 'profile';
  if (!changed) return 'missing';
  return Date.parse(repo.pushedAt) - Date.parse(changed) >= STALE_README_DAYS * DAY ? 'stale' : 'current';
}

export function readLoomActivity({ readRuns, ledger, status, since, at, jobId }) {
  const inWeek = (iso) => Date.parse(iso) >= since.getTime();
  const named = new Map(AUTOMATIONS.map((item) => [item.id, item.name]));
  const runs = readRuns().filter((item) => inWeek(item.updatedAt ?? item.createdAt) && item.jobId !== jobId)
    .map((item) => ({ ...item, name: named.get(item.jobId) ?? item.jobId }));
  const changes = ledger.list().filter((change) => inWeek(change.createdAt));
  const problems = Object.entries(status).filter(([, value]) => value?.problem).map(([provider, value]) => `${provider}: ${value.problem}`);
  return { runs, changes, problems, from: day(since.toISOString()), to: day(at.toISOString()) };
}

export function loomActivityBlocks({ runs, changes, problems, from, to }) {
  const blocks = [para(`What the automation hub did from ${from} to ${to}. Written by the hub; nothing here needs a reply.`)];
  blocks.push(heading('Needs your attention'));
  const attention = [
    ...problems,
    ...runs.filter((run) => run.state === 'failed').map((run) => `${run.name} failed on ${run.date}: ${run.summary}`),
  ];
  blocks.push(...(attention.length ? attention.slice(0, 20).map(bullet) : [para('Nothing.')]));
  blocks.push(heading('Runs'));
  const named = new Map(AUTOMATIONS.map((item) => [item.id, item.name]));
  if (!runs.length) blocks.push(para('No runs this week.'));
  for (const id of new Set(runs.map((run) => run.jobId))) {
    const mine = runs.filter((run) => run.jobId === id);
    const ok = mine.filter((run) => run.state === 'succeeded').length;
    blocks.push(bullet(`${named.get(id) ?? id}: ${mine.length} run${mine.length === 1 ? '' : 's'}, ${ok} succeeded. Latest: ${mine[0].summary}`));
  }
  blocks.push(heading('Changes made outside your PC'));
  const applied = changes.filter((change) => change.state === 'applied' || change.state === 'undone');
  blocks.push(...(applied.length ? applied.slice(0, 40).map((change) => bullet(`${day(change.createdAt)} ${change.label}${change.state === 'undone' ? ' (undone)' : ''}`)) : [para('None.')]));
  if (applied.length > 40) blocks.push(para(`And ${applied.length - 40} more on the dashboard’s Changes page.`));
  return blocks;
}
