// Weekly report: every Sunday evening, one Notion page under the report page with what each automation did
// in the last 7 days, every change the hub made outside the PC, what needs your attention, and
// READMEs that look out of date (code pushed lately, README untouched for 90 days or more).
// It only ever creates its own page, once per week.
import { DAY, STALE_README_DAYS, day, loomActivityBlocks, readLoomActivity, readmeStatus, reportBlock } from './loom-report.mjs';
import { createGitHub, githubUser } from '../github/repos.mjs';
import { HttpStatusError } from '../http.mjs';
import { createNotion, reportPageId } from '../notion/client.mjs';

export const JOB_ID = 'weekly-report';
export const TARGET = 'notion-report';
const heading = (content) => reportBlock('heading_2', content);
const bullet = (content) => reportBlock('bulleted_list_item', content);
const para = (content) => reportBlock('paragraph', content);

// Repos pushed in the last 90 days whose README is 90+ days older than the last push.
export async function staleReadmes({ github, repos, now, signal }) {
  const stale = [];
  for (const repo of repos) {
    if (repo.archived || !repo.pushedAt || repo.name.toLowerCase() === githubUser().toLowerCase()) continue;
    const pushed = Date.parse(repo.pushedAt);
    if (now.getTime() - pushed > STALE_README_DAYS * DAY) continue;
    const changed = await github.lastChanged(repo.fullName, 'README.md', { signal }).catch(() => null);
    const status = readmeStatus(repo, changed, githubUser());
    if (status === 'missing') stale.push(`${repo.name}: no README.md`);
    if (status === 'stale') stale.push(`${repo.name}: README last changed ${day(changed)}, code pushed ${day(repo.pushedAt)}`);
  }
  return stale;
}

export function reportBlocks({ stale, ...activity }) {
  const blocks = loomActivityBlocks(activity);
  blocks.push(heading('READMEs that may be out of date'));
  blocks.push(...(stale.length ? stale.slice(0, 20).map(bullet) : [para('None.')]));
  return blocks;
}

export function createWeeklyReportJob({ connections, openLedger, readRuns, fetch: fetchImpl = fetch, now = () => new Date() }) {
  async function run(context = {}) {
    const report = typeof context.report === 'function' ? context.report : () => {};
    const { signal } = context;
    const notionKey = connections().token('notion');
    if (!notionKey) return { summary: 'Skipped: Notion isn’t connected yet. Add your Notion key on the Accounts page.' };
    const at = now();
    const to = day(at.toISOString());
    const since = new Date(at.getTime() - 7 * DAY);
    const ledger = openLedger();
    try {
      if (ledger.lastWritten(TARGET, to, 'page') !== undefined) return { summary: 'This week’s report is already in Notion.' };
      report('Collecting the week’s runs and changes.');
      const status = connections().status?.() ?? {};
      const activity = readLoomActivity({ readRuns, ledger, status, since, at, jobId: JOB_ID });

      report('Checking READMEs on GitHub.');
      const github = createGitHub({ token: connections().token('github'), fetch: fetchImpl });
      let stale = [];
      try { stale = await staleReadmes({ github, repos: await github.listRepos({ signal }), now: at, signal }); }
      catch (error) { if (signal?.aborted) throw error; stale = [`Couldn’t check GitHub this week (${error.message}).`]; }

      const title = `Hub report: week to ${to}`;
      const blocks = reportBlocks({ ...activity, stale });
      report('Writing the report to Notion.');
      const notion = createNotion({ token: notionKey, fetch: fetchImpl });
      const change = ledger.begin({ runId: context.runId ?? `manual-${at.toISOString()}`, jobId: JOB_ID, target: TARGET, targetId: to, field: 'page', label: `Weekly report for ${to}`, before: null, after: { title } });
      try {
        const page = await notion.createChildPage(reportPageId(), title, blocks, { signal });
        ledger.applied(change.id, { after: { title, pageId: page.id, url: page.url } });
      } catch (error) {
        ledger.failed(change.id, error.message);
        if (error instanceof HttpStatusError && error.service === 'Notion' && [401, 403, 404].includes(error.status)) {
          throw new Error('Notion can’t see your report page. Give the integration access to it (see the Accounts page).');
        }
        throw error;
      }
      return { summary: `Weekly report written to Notion: ${activity.runs.length} runs, ${activity.changes.length} changes, ${stale.length} READMEs to look at.` };
    } finally {
      ledger.close();
    }
  }
  return { run };
}
