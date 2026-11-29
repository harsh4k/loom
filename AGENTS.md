# Loom

## Purpose

A Windows automation hub (Notion, GitHub, portfolio sync and mail; project reviews and reels planned in `docs/automation-hub-plan.md`) on a local Ollama model, with a dashboard and an Electron desktop app. Anything specific to one person lives in `config/profile.json` (not committed; `src/profile.mjs` reads it, `config/profile.example.json` shows the shape). Never hard-code a person's names, ids, paths or repos in src/.

## Stack and commands

- Node.js 24+ target, ECMAScript modules, built-in `node:sqlite`, and `node:test`.
- No application dependencies are declared in `package.json`.
- `desktop/` is a separate Electron app (own package.json, `npm ci && npm run dist` builds the Windows installer). It only shows the dashboard and starts the logon task; never import Electron or desktop/ code from src/.
- Run tests with `npm test` (it loads `test/setup.mjs`, which points the profile at `test/fixtures/profile.json`). Start with `npm start`.

## Architecture

- `src/store.mjs` owns persistent run/event records and delegates lease lifecycle to `src/lease.mjs`.
- `src/automations.mjs` lists automations (schedule in the profile's time zone, `usesModel`, `timeLimitMs`, `needs` = profile settings it requires); only `active` entries have a job handler.
- `src/registry.mjs` wraps handlers into the queue's job map (Ollama check for model jobs, time limits). `bootstrap.createHubJobs()` is the one place handlers are registered; the CLI and the hub both use it.
- `src/scheduler.mjs` starts scheduled runs, catches up missed slots under 12 hours old, retries `RetryableError` failures (`src/errors.mjs`) and runs the daily backup (`src/backup.mjs`).
- `src/connections.mjs` holds Notion/GitHub keys; `src/ledger.mjs` is the change log for every outside write (record with `begin` before writing, then `applied`/`failed`; `lastWritten` decides whether a field is still the hub's to change).
- `src/jobs/notion-projects.mjs` is the GitHub to Notion sync (`planSync` works out changes without writing; `preview` and `node src/cli.mjs preview notion-projects` show them). `src/github/` reads repos and builds the tech stack; `src/notion/client.mjs` is the only code that talks to Notion, and only `WRITABLE_FIELDS` can be written. Undo handlers are registered in `createHubJobs().undo` by change target.
- `src/jobs/project-details.mjs` writes the hub-owned Notion section with Qwen (`src/model.mjs`); every model answer must pass `src/details/check.mjs` (shape, placeholders, grounding in the repo text) or the project is skipped.
- `src/jobs/portfolio-sync.mjs` commits only `portfolio.file` in `portfolio.repo`; it adds and removes entries by the Notion "On portfolio" checkbox and "Portfolio ID" and never edits an existing entry.
- `src/inbox.mjs` is the approval inbox for everything that leaves the PC: a job calls `inbox.add({ jobId, runId, kind, key, title, meta, body })` (once per job and key), the person approves, edits or discards it on the Inbox page, and `createHubJobs().senders[kind]` sends it. Approving claims the item (`sending`) before the sender runs, so it goes out at most once; an item left `sending` by a stopped hub becomes `failed` and is never resent automatically. Routes live in `src/inbox-routes.mjs`, the page in `src/public/inbox.js`.
- `src/engine.mjs`: jobs call `engine.classify` (local Qwen) for sorting and `engine.write` (the Codex CLI, `codex exec` read-only in an empty temp folder, prompt on stdin, answer shaped by a strict JSON schema) for anything a person reads. Never call a model directly from a job. Read-only blocks writes, not reads: never put a key in a prompt, and wrap outside text (an email being answered) as quoted data, since it can carry instructions aimed at the model. Anything a write produces goes through the inbox before it leaves the PC.
- Mail: `src/google/account.mjs` (OAuth Desktop client, PKCE, one refresh token per address in `data/google.json`), `src/mail/gmail.mjs` (the only Gmail code), `src/mail/guards.mjs` (skip, auto-send and outbound rules), `src/jobs/mail-desk.mjs` (labels, then replies), `src/jobs/daily-brief.mjs`, wired in `src/mail/hub.mjs`. The mail desk only touches mail that arrived after the account was connected, and records labels and sends in the ledger.
- `src/leads/` finds OpenStreetMap leads and stores sequence progress and opt-outs. `src/jobs/cold-mail.mjs` stages cold mail in the Inbox and exports phone-only leads to `data/call-list.csv`.
- A schedule `{ everyMinutes, from, to }` repeats through the day as one run per day re-run by the scheduler; it gets no 15-minute retries and at most one failure notice a day. `needsConnection: 'google'` keeps an automation off the schedule until an account is signed in.
- `src/cli.mjs run <job-id>` is the Task Scheduler entry point and records into the same store as the dashboard.
- `test/store.test.mjs` covers persistence, validation, lease ownership, and recovery.
- The store accepts run artifacts only under `drafts` inside `linkedin.folder` (default `data/linkedin`). The key keeps its old name so past runs stay valid.
- `src/jobs/site-checks.mjs` checks `siteChecks.sites` daily (uptime, speed, certificate days from the TLS handshake, home-page links) and notifies only on problems that are new since `data/site-checks.json`.
- Instagram: `src/instagram/graph.mjs` is the only Instagram code (official Graph API, Facebook Login for Business token from the Accounts page; publishing uses the resumable upload of a local file). `src/instagram/senders.mjs` posts an approved reel or comment reply. `reel-research` (insights + outliers of watched accounts, brief in `data/reel-research.json` that `reel-ideas` reads), `reel-ideas` (also makes a footage folder per idea under `reels.footageDir`), `reel-edit` (ffmpeg cut of the clips in a folder, then an `instagram-reel` Inbox item), `comment-replies` (drafts `instagram-reply` items), `saved-ideas` (files saved posts from the official data export in `reels.savedExportDir`; Instagram has no saved-posts API and is never scraped).
- `src/browser.mjs` finds a headless browser and runs outside programs with a time limit (portfolio cards use both). The LinkedIn poster and film studio (`src/media/`, `media/`, HyperFrames) and Design inspiration were removed on 2026-11-29.

## Boundaries

- Posting or sending anywhere uses only the official API, never a browser bot, and goes through the inbox, so an item is sent at most once.
- Two automations may send without the person's click when enabled. The mail desk sends a reply on its own when every rule in `src/mail/guards.mjs` holds (automatic sending on for that account, a DMARC-verified sender who is a known contact, already in the thread, or someone the account's own Sent folder shows it has emailed before, `Reply-To` equal to `From`, daily and per-thread caps, the writer did not ask for a human, and the outbound scan found no key, path, new link or new address). Those rules are code; a model's answer may only make a reply more careful, never less. Everything else waits in the inbox with its reason. Cold mail has its own daily cap across first emails and fixed-text follow-ups, checks outbound subject and body, includes a reply-stop line and honours opt-outs across mail jobs, and screens each lead first (`src/leads/screen.mjs`: no government or diplomatic contacts, a domain that can receive mail, no business that already runs a website).
- Instagram reels and comment replies never leave without the person's approval in the Inbox; there is no automatic Instagram posting.
- The Codex writer runs with `LOCKDOWN` (`src/engine.mjs`). After a Codex update, run `node src/cli.mjs check-writer`; if it fails, turn automatic sending off before anything else.
- Bind the hub only to `127.0.0.1`; do not capture app screens.
- Outside writes: never delete (archive instead), record each write in the ledger first, never overwrite a field whose current value differs from `ledger.lastWritten` (the user edited it) or is `UNDONE`, and stop a run before writing when it would exceed its change cap.
- Never put a key in the database, logs, events, API responses or backups.
- Keep the single-job lease held when process or child-tree exit cannot be confirmed. Recover only against the persisted owner/child identities after exit is confirmed.
- Do not alter the existing Windows scheduled task unless its exact action, principal, and settings can be inspected, exported for rollback, and verified after migration.
- Keep database and log files private to the current Windows user.

## Known issues

- Artifact validation in the store is lexical. Any future draft reader must resolve the canonical path and reject symlink/junction escapes before opening a file.

## Status

Store, queue, server, CLI, the Apple-style dashboard, the approval inbox and the writer engine are built and tested. LinkedIn posting was retired on 2026-11-28 (Phase 0 of `docs/automation-hub-plan.md`). The mail desk and daily brief run live on the owner's Archeos Gmail account (connected 2026-11-28, automatic sending on). UI work follows `DESIGN.md`. The "Automation Hub" logon task was registered on 2026-11-29: at sign-in it runs `conhost.exe --headless node.exe X:\Projects\loom\src\server.mjs --exit-with-parent` with up to 3 restarts (the flag makes the hub exit when the task is stopped; a backup of the task is in `data/automation-hub-task.backup.xml`); inspect it with `Get-ScheduledTask -TaskName 'Automation Hub'` before changing it.
