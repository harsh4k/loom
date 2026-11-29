import { spawn, spawnSync } from 'node:child_process';
import { chmod, lstat, mkdir, statfs } from 'node:fs/promises';
import path from 'node:path';
import { createNotionProjectsJob } from './jobs/notion-projects.mjs';
import { createPortfolioSyncJob } from './jobs/portfolio-sync.mjs';
import { createProjectDetailsJob } from './jobs/project-details.mjs';
import { createProjectReviewJob } from './jobs/project-review.mjs';
import { createReelIdeasJob } from './jobs/reel-ideas.mjs';
import { createReelResearchJob } from './jobs/reel-research.mjs';
import { createReelEditJob } from './jobs/reel-edit.mjs';
import { createCommentRepliesJob } from './jobs/comment-replies.mjs';
import { createSavedIdeasJob } from './jobs/saved-ideas.mjs';
import { createInstagramSenders } from './instagram/senders.mjs';
import { createEngine } from './engine.mjs';
import { createModel } from './model.mjs';
import { findBrowser, runProcess } from './browser.mjs';
import { AUTOMATIONS } from './automations.mjs';
import { backupIfDue, lastBackupAt } from './backup.mjs';
import { createConnections } from './connections.mjs';
import { createInboxReviewer, openInbox } from './inbox.mjs';
import { createSiteChecksJob } from './jobs/site-checks.mjs';
import { openSiteList } from './sites.mjs';
import { createMailParts, GOOGLE_FILE, MAIL_STATE_FILE } from './mail/hub.mjs';
import { getProfile } from './profile.mjs';
import { openLedger } from './ledger.mjs';
import { createNotifier } from './notify.mjs';
import { createOllamaKeeper } from './ollama.mjs';
import { createQueue } from './queue.mjs';
import { buildJobs } from './registry.mjs';
import { createScheduler } from './scheduler.mjs';
import { createServer } from './server.mjs';
import { openSettings } from './settings.mjs';
import { openStore } from './store.mjs';
import { fileURLToPath } from 'node:url';

export const DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data');
export const DATABASE = 'hub.sqlite';
const SQLITE_FILES = [DATABASE, `${DATABASE}-wal`, `${DATABASE}-shm`, `${DATABASE}-journal`];
// LinkedIn posting is retired, but on PCs that used it these files can still hold a sign-in and
// the posted log, so they stay locked to the current user until the person deletes them.
const LINKEDIN_ACCOUNT_FILE = 'linkedin.json';
const LINKEDIN_LEDGER_FILE = 'linkedin-posted.json';
export const CONNECTIONS_FILE = 'connections.json';
export const SETTINGS_FILE = 'hub-settings.json';
export const PROJECT_DETAILS_FILE = 'project-details.json';
export const SITE_LIST_FILE = 'site-list.json';
export const SITE_CHECKS_FILE = 'site-checks.json';
export const CALL_LIST_FILE = 'call-list.csv';
export const REEL_RESEARCH_FILE = 'reel-research.json';
export const COMMENTS_FILE = 'comment-replies.json';
export const SAVED_IDEAS_FILE = 'saved-ideas.json';
const PRIVATE_FILES = [
  ...SQLITE_FILES, LINKEDIN_ACCOUNT_FILE, LINKEDIN_LEDGER_FILE, CONNECTIONS_FILE,
  SETTINGS_FILE, PROJECT_DETAILS_FILE, SITE_LIST_FILE, SITE_CHECKS_FILE, CALL_LIST_FILE, GOOGLE_FILE, MAIL_STATE_FILE,
  REEL_RESEARCH_FILE, COMMENTS_FILE, SAVED_IDEAS_FILE,
];

// Every active automation's job, ready for the queue. The CLI and the hub both use this, so a
// scheduled run and a dashboard run behave the same way.
export function createHubJobs({
  dataDir = DATA_DIR, handlers = {}, ollama = createOllamaKeeper(),
  connections = createConnections({ file: path.join(dataDir, CONNECTIONS_FILE) }), fetch: fetchImpl = fetch,
} = {}) {
  // Each run opens the change log on its own, so the CLI and the hub share one record.
  const notionProjects = createNotionProjectsJob({ connections: () => connections, openLedger: () => openLedger(path.join(dataDir, DATABASE)), fetch: fetchImpl });
  const projectDetails = createProjectDetailsJob({
    connections: () => connections, openLedger: () => openLedger(path.join(dataDir, DATABASE)),
    askJson: createModel(), stateFile: path.join(dataDir, PROJECT_DETAILS_FILE), fetch: fetchImpl,
  });
  // New portfolio cards get a picture of the live site and words written by Qwen in the site's voice.
  const portfolioCards = {
    askJson: createModel(), browserPath: findBrowser(), ffmpeg: process.env.HUB_FFMPEG_PATH || 'ffmpeg',
    run: (command, args, options) => runProcess(spawn, command, args, options), workRoot: path.join(dataDir, 'portfolio-work'),
  };
  const portfolioSync = createPortfolioSyncJob({ connections: () => connections, openLedger: () => openLedger(path.join(dataDir, DATABASE)), fetch: fetchImpl, cards: portfolioCards });
  const projectReview = createProjectReviewJob({
    connections: () => connections, openLedger: () => openLedger(path.join(dataDir, DATABASE)), fetch: fetchImpl,
    engine: createEngine(),
    readRuns: () => { const store = openStore(path.join(dataDir, DATABASE)); try { return store.getSnapshot().runs; } finally { store.close(); } },
  });
  const ledgerFor = () => openLedger(path.join(dataDir, DATABASE));
  const reelIdeas = createReelIdeasJob({
    connections: () => connections, openLedger: ledgerFor, fetch: fetchImpl,
    engine: createEngine(), researchFile: path.join(dataDir, REEL_RESEARCH_FILE),
  });
  const reelResearch = createReelResearchJob({ connections: () => connections, openLedger: ledgerFor, engine: createEngine(), stateFile: path.join(dataDir, REEL_RESEARCH_FILE), fetch: fetchImpl });
  const reelEdit = createReelEditJob({
    openInbox: () => openInbox(path.join(dataDir, DATABASE)), profile: getProfile,
    ffmpeg: process.env.HUB_FFMPEG_PATH || 'ffmpeg', ffprobe: process.env.HUB_FFPROBE_PATH || 'ffprobe',
    run: (command, args, options) => runProcess(spawn, command, args, options),
  });
  const commentReplies = createCommentRepliesJob({ connections: () => connections, engine: createEngine(), openInbox: () => openInbox(path.join(dataDir, DATABASE)), stateFile: path.join(dataDir, COMMENTS_FILE), fetch: fetchImpl });
  const savedIdeas = createSavedIdeasJob({ connections: () => connections, openLedger: ledgerFor, stateFile: path.join(dataDir, SAVED_IDEAS_FILE), fetch: fetchImpl });
  const instagramSenders = createInstagramSenders({ connections: () => connections, openLedger: ledgerFor, fetch: fetchImpl });
  const mail = createMailParts({ dataDir, database: DATABASE, fetch: fetchImpl, nameOf: (id) => AUTOMATIONS.find((item) => item.id === id)?.name ?? id });
  const siteList = openSiteList(path.join(dataDir, SITE_LIST_FILE));
  const siteChecks = createSiteChecksJob({ stateFile: path.join(dataDir, 'site-checks.json'), notify: createNotifier(), siteList, fetch: fetchImpl });
  const jobs = buildJobs({
    'notion-projects': notionProjects, 'project-details': projectDetails,
    'portfolio-sync': portfolioSync, 'project-review': projectReview,
    'reel-ideas': reelIdeas, 'reel-research': reelResearch, 'reel-edit': reelEdit,
    'comment-replies': commentReplies, 'saved-ideas': savedIdeas,
    ...mail.jobs,
    'site-checks': siteChecks,
    // Tests swap a job's handler here to drive the hub without touching Notion or GitHub.
    ...handlers,
  }, { automations: AUTOMATIONS, ollama });
  return {
    jobs, ollama, notionProjects, google: mail.google, siteList,
    isReady: (automation, profile) => (automation.needsConnection === 'instagram'
      ? Boolean(connections.token('instagram'))
      : mail.isReady(automation, profile))
      && (!automation.needsSites || profile.siteChecks.sites.length + siteList.list().length > 0),
    // How each inbox item kind is sent once approved. Posting jobs add theirs here.
    senders: { ...mail.senders, ...instagramSenders },
    undo: { 'notion-page': notionProjects.undo, 'notion-section': projectDetails.undo, 'portfolio-file': portfolioSync.undo },
  };
}

// Full System32 paths: a bare name resolves through PATH, where Git's own `whoami` (or a planted
// copy) can come first and report the wrong user for the data folder's permissions.
const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');

function windowsUserSid() {
  const result = spawnSync(path.join(SYSTEM32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
  const sid = result.stdout?.match(/S-\d+(?:-\d+)+/i)?.[0];
  if (result.error || result.status !== 0 || !sid) throw new Error('Could not identify the current Windows user.');
  return sid;
}

function setWindowsAcl(target, sid, directory) {
  const rights = directory ? '(OI)(CI)F' : 'F';
  const result = spawnSync(path.join(SYSTEM32, 'icacls.exe'), [
    target, '/inheritance:r', '/grant:r', `*${sid}:${rights}`, `*S-1-5-18:${rights}`, `*S-1-5-32-544:${rights}`,
  ], { encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) throw new Error('Could not secure the automation hub data directory.');
}

export async function secureDataDirectory(directory) {
  await mkdir(directory, { recursive: true });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Hub data path must be a real directory.');
  if (process.platform === 'win32') {
    const sid = windowsUserSid();
    setWindowsAcl(directory, sid, true);
    for (const name of PRIVATE_FILES) {
      const file = path.join(directory, name);
      try {
        const entry = await lstat(file);
        if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('Hub database files must be regular files.');
        setWindowsAcl(file, sid, false);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
  } else {
    await chmod(directory, 0o700);
    for (const name of PRIVATE_FILES) {
      try {
        const file = path.join(directory, name);
        const entry = await lstat(file);
        if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('Hub database files must be regular files.');
        await chmod(file, 0o600);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
      }
    }
  }
}

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

// `ollama` and `schedule` exist so tests can run the hub without starting Ollama or the schedule.
export async function startHub({ port = Number(process.env.PORT) || 4173, handlers = {}, ollama: keeper = createOllamaKeeper(), schedule = true } = {}) {
  await secureDataDirectory(DATA_DIR);
  const dbPath = path.join(DATA_DIR, DATABASE);
  const store = openStore(dbPath);
  const ledger = openLedger(dbPath);
  const inbox = openInbox(dbPath);
  inbox.recoverInterrupted();
  const settings = openSettings(path.join(DATA_DIR, SETTINGS_FILE));
  const connections = createConnections({ file: path.join(DATA_DIR, CONNECTIONS_FILE) });
  const { jobs, ollama, undo, senders, google, isReady, siteList } = createHubJobs({ handlers, ollama: keeper, connections });
  const inboxReviewer = createInboxReviewer({ inbox, senders });
  const backupDir = path.join(DATA_DIR, 'backup');
  let queue;
  let app;
  let scheduler;
  try {
    // The queue reports each finished run to the scheduler, which is created right after it.
    queue = createQueue({ store, jobs, onSettled: (info) => scheduler?.onSettled(info) });
    queue.pause();
    scheduler = createScheduler({
      automations: AUTOMATIONS, queue, store, settings, notify: createNotifier(),
      // Once a day: back up, then prune activity older than 90 days (run history is kept).
      backup: async () => {
        const extra = [SETTINGS_FILE, PROJECT_DETAILS_FILE, SITE_LIST_FILE, MAIL_STATE_FILE, COMMENTS_FILE, SAVED_IDEAS_FILE].map((name) => path.join(DATA_DIR, name));
        const made = await backupIfDue({ dbPath, dir: backupDir, extraFiles: extra });
        if (made) store.pruneEvents(new Date(Date.now() - 90 * 24 * 60 * 60 * 1000));
      },
      log: (message) => console.log(message),
      isReady: (automation) => isReady(automation, getProfile()),
    });
    const health = async () => {
      const disk = await statfs(DATA_DIR).catch(() => null);
      return {
        ollama: await ollama.isUp(),
        diskFreeBytes: disk ? disk.bavail * disk.bsize : null,
        lastBackupAt: (await lastBackupAt(backupDir).catch(() => null))?.toISOString() ?? null,
      };
    };
    app = await createServer({
      store, queue, host: '127.0.0.1', port,
      hub: {
        jobIds: Object.keys(jobs), settings, connections, ledger, health,
        retries: scheduler.pendingRetries, undo, inbox, inboxReviewer, google, siteList,
        isReady: (automation) => isReady(automation, getProfile()),
      },
    });
    queue.resume();
    if (schedule) scheduler.start();
  } catch (error) {
    scheduler?.stop();
    queue?.destroy();
    inbox.close();
    ledger.close();
    store.close();
    throw error;
  }

  let closing;
  const close = () => {
    closing ??= (async () => {
      scheduler.stop();
      queue.destroy();
      await app.close();
      while (queue.snapshot().activeRun) await delay(50);
      inbox.close();
      ledger.close();
      store.close();
    })();
    return closing;
  };
  return { ...app, store, queue, close };
}

// True while a process with this id exists (signal 0 only checks; it sends nothing).
export function processAlive(pid, kill = process.kill) {
  try { kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

// `--exit-with-parent` is for the "Automation Hub" logon task, which runs the hub under a
// headless console: stopping the task ends that console but not Node, so the hub watches its
// parent and shuts down cleanly when it goes.
export async function runHub({ exitWithParent = process.argv.includes('--exit-with-parent'), parentPid = process.ppid, checkMs = 5_000 } = {}) {
  const app = await startHub();
  console.log(`Automation hub listening at http://127.0.0.1:${app.address.port}`);
  let stopping = false;
  let watcher = null;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (watcher) clearInterval(watcher);
    void app.close().then(() => { process.exitCode = 0; }, () => { process.exitCode = 1; });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (exitWithParent && parentPid > 0) {
    watcher = setInterval(() => { if (!processAlive(parentPid)) stop(); }, checkMs);
    watcher.unref?.();
  }
  return { stop };
}
