# Loom automation hub: plan

Written 2026-11-28. Loom is the one controller: every automation is a Loom job,
shows on the dashboard, runs on Loom's scheduler, and waits in Loom for approval
before anything leaves the machine.

Nothing in this plan is built yet. Items marked **(assumed)** are guesses
waiting on the owner's answers at the end.

## Where Loom stands today

| Job | State | Keep? |
|---|---|---|
| `notion-projects` (GitHub to Notion sync) | works, owner likes it | keep |
| `project-details` (model-written Notion section) | works | keep, swap the writer engine |
| `portfolio-sync` | works | keep |
| `weekly-report` | removed 2026-11-29 | folded into `project-review` |
| `linkedin-draft`, `linkedin-post` | output judged not good | **retire** |
| `design-inspo` | depends on `src/media/` | decide (open question 6) |

Not running at all right now:

- The "Automation Hub" Windows logon task does not exist, so the hub never starts.
- Ollama is not answering.
- Hermes needs `hermes pm repair` before it runs.

## Phase 0: foundation (before any new automation)

**0.1 Retire LinkedIn. Done 2026-11-28.** The LinkedIn jobs, `src/linkedin/`,
`src/copy/`, `src/eval/`, their scripts, `config/brand.json`, the Drafts page and
their tests are gone. `src/media/` stays, with `design-inspo` set to planned,
until the reels work decides whether to reuse it.

**0.2 One approval inbox. Done 2026-11-28.** `src/inbox.mjs`, the Inbox page and
its routes. Every outward action becomes an item: Approve and send, Edit or
Discard. Approving claims the item before sending, so it goes out at most once;
an item cut off mid-send is marked failed at the next start, never resent.
Auto-approve per automation is not built; nothing sends without a click.

**0.3 Writer engine. Done 2026-11-28.** `src/engine.mjs`:

| Engine | Used for | Runs on |
|---|---|---|
| A. `classify` | sorting and labelling | local Qwen on Ollama (`qwen3.5:9b` in `src/model.mjs`) |
| B. `write` | anything a person reads | the Codex CLI on your ChatGPT plan, `codex exec` read-only, in an empty temp folder, answer shaped by a JSON schema |

Checked 2026-11-29: OpenAI's docs call API keys "the right default for
automation" and ChatGPT sign-in the advanced option, and list wanting plan rate
limits instead of API billing as a valid reason for it
(learn.chatgpt.com/docs/non-interactive-mode, learn.chatgpt.com/docs/auth). The
Terms of Use forbid circumventing rate limits; nothing found forbids personal
scheduled use. Verdict: gray, leaning allowed. Each draft counts against the
plan's 5-hour and weekly allowance; about 30 a day is small, but if Codex starts
answering with usage-limit errors, switch the engine to an API key.

**0.3b Fixes found on the way. Done.** The hub ran `whoami` and `icacls` by bare
name, so a planted copy earlier in PATH could fake the user the data folder is
locked to; both now run from System32. The media test no longer depends on
your private `config/projects.json`.

**0.4 Connections.** Add these to the Accounts page, in this order:

1. Gmail (OAuth, read scope plus `gmail.compose` for drafts, and send scope only after approval works)
2. Instagram Graph API (needs a Business or Creator account linked to a Facebook page)
3. A sending account on a separate domain for cold mail

**0.5 Bring the hub back.** Register the "Automation Hub" logon task (on the
owner's yes; inspect and export any old task first, as AGENTS.md says), start
Ollama at login, and repair Hermes or drop it. Until then, the Loom desktop app
starts the hub itself when you open it, and the hub stops when the PC does.

## The automations

Effort: S = a day, M = 2 to 4 days, L = a week or more.

| # | Job id | Trigger | Does | Output | Approval gate | Needs | Engine | Effort |
|---|---|---|---|---|---|---|---|---|
| 1 | `mail-triage` | every 30 min | sorts new mail into client, lead, admin, newsletter, spam; flags anything urgent | labels + a triage list on the dashboard | none (labels are reversible) | Gmail | A | M |
| 2 | `mail-drafts` | after triage | drafts replies to client and lead mail in your voice, using the thread and Notion project notes | Gmail drafts + inbox items | you send, or approve in Loom | Gmail | B | M |
| 3 | `studio-inbox` **(assumed)** | with 1 | same as 1 and 2 for the brand-studio inbox | as above | as above | its mail account | A + B | S once 1 and 2 exist |
| 4 | `lead-research` | weekly | builds a lead list from a source you choose and researches each lead's site (what is weak, what you could fix) | a Notion leads database | none (read only) | lead source | B | M |
| 5 | `cold-draft` | after 4 | one personal email per lead, naming a real problem on their site | inbox items | **every email approved** | Notion | B | S |
| 6 | `cold-send` | daily | sends approved emails under a daily cap, schedules 2 follow-ups, stops on any reply or unsubscribe | sent log in the ledger | approval in 5 | sending domain | none | M |
| 7 | `project-review` | weekly, Sunday | for each active repo: commits, open issues, failing CI, stale branches, risky diffs (a code-review pass), what to do next | one Notion review page; replaces `weekly-report` | none | GitHub, Notion | B | M |
| 8 | `reel-research` | weekly | your own reels' reach and retention (Graph API insights) plus outliers from accounts you name; why each worked (hook, format, length) | research note in Notion | none | Instagram Graph | B | M |
| 9 | `reel-ideas` | after 8 | 5 or 6 ideas with hooks; you pick | inbox items | you pick | | B | S |
| 10 | `reel-script` | after 9 | script, shot list, on-screen text, caption and hashtags | Notion page per reel | you approve | | B | S |
| 11 | `reel-edit` | on demand | cuts your footage to the script: captions, music bed and render with ffmpeg or Remotion | mp4 in the reels folder | you review the video | footage folder | local | L |
| 12 | `reel-post` | scheduled slot | posts the approved reel through the official Graph API at the best time | the post, recorded in the ledger | **approved in 11** | Instagram Graph | none | M |
| 13 | `comment-replies` | hourly | drafts replies to comments on your posts | inbox items | approve each reply (or auto for a short safe list) | Instagram Graph | B | M |
| 14 | `saved-ideas` | on demand | imports your Instagram saved posts from the official data export and sorts them into automation, design and content ideas | an ideas database in Notion | none | an Instagram data export | A + B | S |
| 15 | `client-sites` | daily | checks every client site: uptime, SSL expiry, broken links and a weekly Lighthouse score | dashboard tile + alert | none | the list of sites | none | S |
| 16 | `daily-brief` | 8am | yesterday's runs, today's calendar, mail needing you, inbox items waiting | one notification + dashboard page | none | Gmail, calendar | B | S |

Kept from today: `notion-projects`, `project-details` (switched to engine B),
`portfolio-sync`.

### Why saved posts need the data export (job 14)

Instagram's official API does not return saved posts. Loom never uses browser
bots, so the route is the official data export: in Instagram, Accounts Center,
then Download your information, then JSON. Loom then reads that file.

## Rules every job keeps

- Official APIs only. No browser bots, no scrapers for posting.
- Ledger first: record an outward write before making it, and never write the same thing twice.
- Nothing leaves the machine without approval unless that job's auto-approve is switched on.
- Cold mail:
  - Every email carries an unsubscribe line and your real name and address.
  - A daily cap (start at 20) and a separate sending domain, so a spam complaint cannot hurt your main address.
  - Never invent proof: no fake clients, numbers or testimonials.
- Keys never go in the database, logs or backups.

## The social post you shared (Ootto)

Ootto is a paid hosted connector ($48 a month, or $10 a week for one brand)
built on a free MIT skills repo, `Ootto-AI/claude-content-skills`. Plan:

- Skip the paid connector. Loom does its job: research, approval and posting.
- Do not run its `install.sh`. It writes about 30 skills into `~/.claude/skills`,
  outside `skills.manifest.json` and the skill budget.
- Cherry-pick through the manifest instead, read first, one at a time:

| Skill | Use in Loom | Cost |
|---|---|---|
| `viral-hook-writer` | job 9 | 1 skill |
| `reel-scripter` | job 10 | 1 skill |
| caption and hashtags | job 10 | 1 skill |
| `ootto-watch` (separate repo) | job 8 video analysis | needs `yt-dlp`, `ffmpeg` (installed), `faster-whisper` |

- Apify (pays per result, about $2.70 per 1,000 on the free plan) only if
  competitor research needs more than the accounts you list by hand.

## Antigravity, made into a working tool (separate workstream)

Today: `GEMINI.md` imports `AGENTS.md`, and 32 shared skills are linked. Its
MCP config holds only `rea`.

1. **Guardrails first.** The push and publish guard (`guard-git`) runs as a hook
   in Claude Code and Codex, but not in Antigravity, so an agent there can push.
   Check whether Antigravity supports hooks; if it does not, keep its terminal
   commands on ask.
2. **MCP servers.** Extend `tools/mcp.mjs` so `mcp.manifest.json` also writes
   `~/.gemini/config/mcp_config.json`: context7 and playwright on by default,
   github and supabase per project.
3. **From the post:** CodeRabbit is worth adding (pull-request review, free for
   public repos). Ralph Loop is what `loop` already does. Conductor is not
   available in Antigravity. Mobbin is paid and `design-taste` covers it.
4. **Verify:** add Antigravity to `doctor.ps1` so the setup checks it like the
   other agents.

## Build order

1. Phase 0 (retire LinkedIn, approval inbox, engine, connections, hub back up)
2. Jobs 1, 2, 16: mail triage, drafts and the daily brief. These save the most time at the lowest risk.
3. Job 7: project review (GitHub and Notion are already connected)
4. Jobs 4 to 6: cold mail
5. Jobs 14, 8, 9, 10: saved ideas, then reels research and scripts (draft only)
6. Jobs 11 to 13: reel editing, posting and comment replies
7. Job 15 whenever a client site goes live; job 3 once the studio inbox is known
8. Antigravity workstream, in parallel at any point

## Open questions for the owner

1. What is the brand studio: your own studio, or a client's? Which mail provider does it use (Gmail, Zoho, other)?
2. Is your main mail Gmail?
3. Cold mail: who are the targets (cafes, clinics, startups, any city)? Where do the leads come from? Can you buy a separate sending domain (about $10 a year)?
4. Reels: is the account Business or Creator, and linked to a Facebook page? Where does your footage live? Should Loom only draft, or also post after approval?
5. What was wrong with the LinkedIn output: the writing, the images and video, or how often it posted?
6. Keep `design-inspo` (it pulls in the video and poster code), or retire it with LinkedIn?
7. The model: `src/model.mjs` pulls `qwen3.5:9b`. You mentioned Qwen 3.8; which tag should Loom use?
