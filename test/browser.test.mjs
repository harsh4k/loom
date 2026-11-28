import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { findBrowser, runProcess } from '../src/browser.mjs';

test('findBrowser prefers an explicit path and otherwise needs a Playwright install', () => {
  assert.equal(findBrowser({ HUB_BROWSER_PATH: process.execPath }), process.execPath);
  assert.equal(findBrowser({}), null);
});

function fakeChild({ code = 0, out = '', hang = false } = {}) {
  const calls = [];
  const spawn = (command, args) => {
    calls.push({ command, args });
    const child = new EventEmitter();
    child.pid = 99;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    // A real process reports closing a moment after it is killed, not during the kill call.
    child.kill = () => setImmediate(() => child.emit('close', null));
    if (command !== 'taskkill.exe' && !hang) setImmediate(() => { child.stdout.emit('data', Buffer.from(out)); child.emit('close', code); });
    return child;
  };
  return { spawn, calls };
}

test('runProcess returns the exit code and output, and stops on a time limit or Stop', async () => {
  const done = fakeChild({ code: 3, out: 'hello' });
  assert.deepEqual(await runProcess(done.spawn, 'tool.exe', ['a'], { timeoutMs: 1000 }), { code: 3, output: 'hello' });
  const slow = fakeChild({ hang: true });
  await assert.rejects(runProcess(slow.spawn, 'C:\\bin\\tool.exe', [], { timeoutMs: 10 }), /tool\.exe timed out/);
  const stopped = fakeChild({ hang: true });
  const controller = new AbortController();
  const pending = runProcess(stopped.spawn, 'tool.exe', [], { timeoutMs: 1000, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /Stopped/);
  if (process.platform === 'win32') assert.ok(stopped.calls.some((call) => call.command === 'taskkill.exe'), 'the whole tree is stopped');
});
