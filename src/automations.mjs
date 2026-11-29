// The automation list. Only `active` entries have a registered job handler; `planned` entries
// are shown as not set up so the hub never implies they are running. `schedule` is wall-clock
// time in the profile's time zone and is run by src/scheduler.mjs; `usesModel` makes the hub start
// Ollama first; `needs` lists the config/profile.json settings the automation can't run without.
import { getProfile } from './profile.mjs';

export const AUTOMATIONS = Object.freeze([
  {
    id: 'mail-desk',
    name: 'Mail desk',
    app: 'gmail',
    status: 'active',
    description: 'Labels new mail in your connected Gmail accounts and answers what needs an answer. A reply goes out on its own only to a known, verified sender; everything else waits in your Inbox with the reason.',
    schedule: { everyMinutes: 30, from: '07:00', to: '23:00', label: 'Every 30 minutes, 7 AM to 11 PM' },
    usesModel: true,
    modelLabel: 'Qwen on Ollama sorts; Codex writes replies',
    needs: ['mail.accounts'],
    // A Gmail account must also be signed in (src/bootstrap.mjs checks it before scheduling).
    needsConnection: 'google',
    timeLimitMs: 25 * 60 * 1000,
  },
  {
    id: 'daily-brief',
    name: 'Daily brief',
    app: 'gmail',
    status: 'active',
    description: 'Each morning: what the mail desk answered yesterday, what is waiting for you in the Inbox, and any automation that failed.',
    schedule: { days: [0, 1, 2, 3, 4, 5, 6], time: '08:00', label: 'Every day at 8:00 AM' },
  },
  {
    id: 'site-checks',
    name: 'Client site checks',
    app: 'web',
    status: 'active',
    description: 'Checks every client site each morning: is it up and fast, when its SSL certificate runs out, and whether the links on its home page work. You get a notice only when something newly goes wrong.',
    schedule: { days: [0, 1, 2, 3, 4, 5, 6], time: '09:00', label: 'Every day at 9:00 AM' },
    // Off the schedule until a site is added on its page or in the profile (src/bootstrap.mjs).
    needsSites: true,
    timeLimitMs: 15 * 60 * 1000,
  },
  {
    id: 'cold-mail',
    name: 'Cold mail',
    app: 'gmail',
    status: 'active',
    description: 'Finds local businesses with contact details and no website listed on OpenStreetMap, sends a short introduction and stops following up when they reply. Businesses with a phone number only go on a call list.',
    schedule: { days: [1, 2, 3, 4, 5, 6], time: '10:30', label: 'Mon to Sat at 10:30 AM' },
    needs: ['coldMail.account', 'coldMail.area'],
    needsConnection: 'google',
    usesModel: false,
    modelLabel: 'Codex writes first emails; follow-ups are fixed text',
    timeLimitMs: 30 * 60 * 1000,
  },
  {
    id: 'notion-projects',
    name: 'Notion projects',
    app: 'notion',
    status: 'active',
    description: 'Reads your GitHub repos and adds, updates or archives the matching pages in your Notion Projects database. Your own edits are never overwritten.',
    schedule: { days: [1], time: '09:00', label: 'Mondays at 9:00 AM' },
    needs: ['github.user', 'notion.projectsDatabaseId'],
  },
  {
    id: 'project-details',
    name: 'Project details',
    app: 'github',
    status: 'active',
    description: 'When a repo changes, Qwen reads its README and code notes and writes a short description and features into a Project details section on its Notion page.',
    schedule: { days: [1], time: '09:30', label: 'Mondays at 9:30 AM' },
    usesModel: true,
    needs: ['github.user', 'notion.projectsDatabaseId'],
    // Up to 8 projects, each one a model call of a minute or two.
    timeLimitMs: 45 * 60 * 1000,
  },
  {
    id: 'portfolio-sync',
    name: 'Portfolio sync',
    app: 'portfolio',
    status: 'active',
    description: 'Adds projects you tick “On portfolio” in Notion to your portfolio’s Work section, with a picture of the live site and words in your site’s voice, and removes ones you untick. Entries already on the site are never edited.',
    schedule: { days: [1], time: '10:00', label: 'Mondays at 10:00 AM' },
    usesModel: true,
    needs: ['notion.projectsDatabaseId', 'portfolio.repo', 'portfolio.file', 'portfolio.imagesDir'],
  },
  {
    id: 'project-review',
    name: 'Project review',
    app: 'notion',
    status: 'active',
    description: 'Reviews active GitHub repos in Notion each Sunday, with recent commits, open work, CI, stale branches, README dates and suggested next steps. It also covers what Loom ran and changed.',
    schedule: { days: [0], time: '19:00', label: 'Sundays at 7:00 PM' },
    needs: ['github.user', 'notion.reportPageId'],
    modelLabel: 'Codex writes the summary',
    timeLimitMs: 20 * 60 * 1000,
  },
  {
    id: 'reel-ideas',
    name: 'Reel ideas',
    app: 'notion',
    status: 'active',
    description: 'Drafts five Instagram Reel ideas and scripts each Monday and adds each new one to your Notion Reels database as an Idea. Never posts to Instagram.',
    schedule: { days: [1], time: '09:10', label: 'Mondays at 9:10 AM' },
    needs: ['reels.notionDatabaseId'],
    modelLabel: 'Codex writes the ideas',
    timeLimitMs: 15 * 60 * 1000,
  },
  {
    id: 'reel-research',
    name: 'Reel research',
    app: 'instagram',
    status: 'active',
    description: 'Each Monday before Reel ideas: how your recent reels did (views, reach, saves, watch time) and which reels stood out on accounts you watch, with why they worked. Writes a Notion page and feeds the patterns to Reel ideas.',
    schedule: { days: [1], time: '08:50', label: 'Mondays at 8:50 AM' },
    needs: ['notion.reportPageId'],
    needsConnection: 'instagram',
    modelLabel: 'Codex explains the standouts',
    timeLimitMs: 15 * 60 * 1000,
  },
  {
    id: 'reel-edit',
    name: 'Reel edit',
    app: 'instagram',
    status: 'active',
    description: 'Cuts a reel when you drop clips into an idea’s footage folder: 1080x1920, the script’s on-screen text, and a music bed if the folder has one. The video waits in your Inbox; it is posted only when you approve it.',
    schedule: { everyMinutes: 30, from: '08:00', to: '23:30', label: 'Every 30 minutes, 8 AM to 11:30 PM' },
    needs: ['reels.footageDir'],
    timeLimitMs: 20 * 60 * 1000,
  },
  {
    id: 'comment-replies',
    name: 'Comment replies',
    app: 'instagram',
    status: 'active',
    description: 'Drafts short replies to new comments on your recent posts. Spam and links are skipped; every reply waits in your Inbox until you approve it.',
    schedule: { everyMinutes: 60, from: '09:00', to: '22:00', label: 'Every hour, 9 AM to 10 PM' },
    needsConnection: 'instagram',
    modelLabel: 'Codex drafts replies',
    timeLimitMs: 15 * 60 * 1000,
  },
  {
    id: 'saved-ideas',
    name: 'Saved ideas',
    app: 'notion',
    status: 'active',
    description: 'Files the posts you saved on Instagram into automation, design and content ideas on a Notion page, from Instagram’s own data export. Only posts not filed before are added.',
    schedule: { days: [0], time: '10:00', label: 'Sundays at 10:00 AM' },
    needs: ['reels.savedExportDir', 'notion.reportPageId'],
    timeLimitMs: 10 * 60 * 1000,
  },
].map((item) => Object.freeze({ ...item })));

// The profile settings an automation still needs, e.g. ['github.user']. Empty when it's ready.
export function missingSetup(automation, profile = getProfile()) {
  return (automation?.needs ?? []).filter((setting) => {
    const value = setting.split('.').reduce((item, key) => item?.[key], profile);
    return Array.isArray(value) ? value.length === 0 : !value;
  });
}
