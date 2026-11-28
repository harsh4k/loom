// Running other programs from the hub: finding a headless browser (portfolio cards photograph the
// live site with it) and running a command with a time limit that can be stopped.
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

const OUTPUT_TAIL = 4 * 1024;

// HUB_BROWSER_PATH if set, else the newest Playwright-installed headless Chromium.
export function findBrowser(env = process.env) {
  if (env.HUB_BROWSER_PATH && existsSync(env.HUB_BROWSER_PATH)) return env.HUB_BROWSER_PATH;
  if (!env.LOCALAPPDATA) return null;
  const root = path.join(env.LOCALAPPDATA, 'ms-playwright');
  let names;
  try { names = readdirSync(root); } catch { return null; }
  const version = (name) => Number(name.split('-').pop()) || 0;
  for (const [prefix, exe] of [['chromium_headless_shell-', path.join('chrome-headless-shell-win64', 'chrome-headless-shell.exe')], ['chromium-', path.join('chrome-win64', 'chrome.exe')]]) {
    const found = names.filter((name) => name.startsWith(prefix) && !name.slice(prefix.length).includes('_'))
      .sort((a, b) => version(b) - version(a))
      .map((name) => path.join(root, name, exe))
      .find((file) => existsSync(file));
    if (found) return found;
  }
  return null;
}

// Runs a command, keeping the last few KB of its output. A time limit or the job's Stop ends the
// whole process tree.
export function runProcess(spawn, command, args, { signal, timeoutMs, env }) {
  return new Promise((resolve, reject) => {
    let output = '';
    let settled = false;
    let child;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
    } catch (error) { reject(error); return; }
    const keep = (chunk) => { output = (output + chunk.toString('utf8')).slice(-OUTPUT_TAIL); };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    const stop = () => {
      if (child.pid && process.platform === 'win32') {
        try { spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* Fall through to kill. */ }
      }
      try { child.kill(); } catch { /* Already gone. */ }
    };
    const timer = setTimeout(() => { if (!settled) { stop(); finish(new Error(`${path.basename(command)} timed out.`)); } }, timeoutMs);
    const onAbort = () => { stop(); finish(new Error('Stopped.')); };
    signal?.addEventListener('abort', onAbort, { once: true });
    function finish(error, code) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) { error.output = output; reject(error); } else resolve({ code, output });
    }
    child.once('error', (error) => finish(error));
    child.once('close', (code) => finish(null, code));
  });
}
