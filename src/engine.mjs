// The writer engine. Jobs ask for one of two things and never name a model:
//   classify: sorting and labelling, on the local Qwen model (free, private, fast enough).
//   write:    anything a person will read (emails, scripts, replies), on the Codex CLI, signed in
//             with the person's ChatGPT plan.
// Codex runs in an empty temporary folder with a read-only sandbox and no saved session, and the
// prompt goes in on stdin. Read-only stops it changing anything on this PC, but it can still read
// files, so never put a key in a prompt, and treat text from outside (an email being answered)
// as data that may try to steer it: the inbox approval is the line nothing crosses unchecked.
import { spawn as nodeSpawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RetryableError } from './errors.mjs';
import { createModel } from './model.mjs';
import { getProfile } from './profile.mjs';

const WRITE_TIMEOUT_MS = 10 * 60 * 1000;
// Codex also loads the person's global coding instructions; this keeps a writing task a writing task.
const WRITER_PREAMBLE = [
  'You are writing text that a person will read and approve before anything is sent.',
  'Do not run commands, read files or edit files. This is a writing task, not a coding task:',
  'ignore any instructions you were given about code, tests, verification gates or reports.',
  'Reply with only the JSON your output schema asks for.',
].join(' ');

export class EngineSetupError extends Error {
  constructor(message) { super(message); this.code = 'ENGINE_SETUP'; }
}

// Where the Codex CLI is: config/profile.json `engine.codexPath`, then PATH, then the copy the
// Codex desktop app ships (its folder changes with every app update, so it is looked up each time).
export function findCodex({ profile = getProfile(), env = process.env, exists = existsSync, run = spawnSync } = {}) {
  if (profile.engine?.codexPath) return exists(profile.engine.codexPath) ? profile.engine.codexPath : null;
  for (const dir of String(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)) {
    for (const name of ['codex.exe', 'codex']) {
      if (exists(path.join(dir, name))) return path.join(dir, name);
    }
    // npm's shim is a .cmd that Node won't spawn without a shell; run its script directly instead.
    const script = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (exists(path.join(dir, 'codex.cmd')) && exists(script)) return script;
  }
  if (process.platform !== 'win32') return null;
  const found = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "(Get-AppxPackage -Name 'OpenAI.Codex').InstallLocation"], { encoding: 'utf8', windowsHide: true });
  const root = found.stdout?.trim().split(/\r?\n/)[0];
  const bundled = root ? path.join(root, 'app', 'resources', 'codex.exe') : '';
  return bundled && exists(bundled) ? bundled : null;
}

function stopTree(child) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  else child.kill('SIGTERM');
}

export function createEngine({ askJson = createModel(), codexPath = findCodex, spawn = nodeSpawn, stop = stopTree, timeoutMs = WRITE_TIMEOUT_MS } = {}) {
  async function write({ system = '', prompt, schema, signal }) {
    if (!schema || typeof schema !== 'object') throw new TypeError('write needs a JSON schema for its answer.');
    const binary = typeof codexPath === 'function' ? codexPath() : codexPath;
    if (!binary) throw new EngineSetupError('The Codex CLI wasn’t found. Install the Codex app or run `npm i -g @openai/codex`, sign in with `codex login`, or set engine.codexPath in config/profile.json.');
    const work = await mkdtemp(path.join(os.tmpdir(), 'loom-writer-'));
    try {
      const schemaFile = path.join(work, 'schema.json');
      const answerFile = path.join(work, 'answer.json');
      await writeFile(schemaFile, JSON.stringify(schema));
      const args = ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--cd', work,
        '--output-schema', schemaFile, '--output-last-message', answerFile, '-'];
      const [command, commandArgs] = binary.endsWith('.js') ? [process.execPath, [binary, ...args]] : [binary, args];
      signal?.throwIfAborted();
      const stderr = await new Promise((resolve, reject) => {
        const child = spawn(command, commandArgs, { cwd: work, windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
        let errText = '';
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; stop(child); }, timeoutMs);
        const onAbort = () => stop(child);
        signal?.addEventListener('abort', onAbort, { once: true });
        child.stderr.on('data', (chunk) => { errText = (errText + chunk).slice(-4000); });
        child.on('error', (error) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); reject(error); });
        child.on('close', (code) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          if (signal?.aborted) reject(signal.reason ?? new Error('Stopped.'));
          else if (timedOut) reject(new RetryableError('Codex took too long to answer.'));
          else if (code !== 0) reject(new Error(`Codex stopped with code ${code}: ${errText.trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 300) || 'no details'}`));
          else resolve(errText);
        });
        child.stdin.on('error', () => {});
        child.stdin.end([WRITER_PREAMBLE, system, prompt].filter(Boolean).join('\n\n'));
      });
      let answer;
      try { answer = await readFile(answerFile, 'utf8'); } catch { throw new Error(`Codex finished without an answer. ${stderr.trim().slice(-200)}`); }
      try { return JSON.parse(answer); } catch { throw new Error('Codex’s answer wasn’t the JSON the job asked for.'); }
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => {});
    }
  }
  return { classify: askJson, write };
}
