import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createEngine, findCodex } from '../src/engine.mjs';

const SCHEMA = { type: 'object', properties: { subject: { type: 'string' }, body: { type: 'string' } }, required: ['subject', 'body'], additionalProperties: false };

// Stops the fake child the way taskkill stops a real one; tests never reach a real process.
const fakeStop = (child) => child.kill();

// A stand-in for the Codex CLI: records how it was started and what it was told, then writes the
// answer file the real CLI would write.
function fakeCodex({ answer, code = 0, stderr = '', hang = false, onStart } = {}) {
  const calls = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.stderr = new EventEmitter();
    let input = '';
    child.stdin = Object.assign(new EventEmitter(), {
      end: (text) => {
        input = text;
        calls.push({ command, args, options, input });
        if (onStart) setImmediate(onStart);
        if (hang) return;
        const out = args[args.indexOf('--output-last-message') + 1];
        setImmediate(async () => {
          if (answer !== undefined) await writeFile(out, typeof answer === 'string' ? answer : JSON.stringify(answer));
          if (stderr) child.stderr.emit('data', stderr);
          child.exitCode = code;
          child.emit('close', code);
        });
      },
    });
    child.kill = () => { child.exitCode = 1; child.emit('close', null); };
    return child;
  };
  return { spawn, calls };
}

test('write runs Codex read-only in an empty folder, with the prompt on stdin, and returns its JSON', async () => {
  const codex = fakeCodex({ answer: { subject: 'Re: menu page', body: 'Hi, Friday works.' } });
  const engine = createEngine({ askJson: async () => ({}), stop: fakeStop, codexPath: 'C:\\Tools\\codex.exe', spawn: codex.spawn });
  const result = await engine.write({ system: 'Write in a warm, short voice.', prompt: 'Reply to the menu email.', schema: SCHEMA });
  assert.deepEqual(result, { subject: 'Re: menu page', body: 'Hi, Friday works.' });
  const [call] = codex.calls;
  assert.equal(call.command, 'C:\\Tools\\codex.exe');
  for (const flag of ['exec', '--ephemeral', '--skip-git-repo-check', '--output-schema', '--output-last-message']) assert.ok(call.args.includes(flag), flag);
  assert.equal(call.args[call.args.indexOf('--sandbox') + 1], 'read-only');
  assert.equal(call.args.at(-1), '-', 'the prompt is read from stdin, never the command line');
  assert.equal(call.args[call.args.indexOf('--cd') + 1], call.options.cwd);
  assert.match(path.basename(call.options.cwd), /^loom-writer-/);
  assert.match(call.input, /not a coding task[\s\S]*warm, short voice[\s\S]*Reply to the menu email\./);
  const schemaFile = call.args[call.args.indexOf('--output-schema') + 1];
  await assert.rejects(readFile(schemaFile), { code: 'ENOENT' }, 'the temporary folder is removed afterwards');
});

test('write runs npm’s Codex script with Node instead of the .cmd shim', async () => {
  const codex = fakeCodex({ answer: { subject: 's', body: 'b' } });
  const engine = createEngine({ askJson: async () => ({}), stop: fakeStop, codexPath: 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js', spawn: codex.spawn });
  await engine.write({ prompt: 'x', schema: SCHEMA });
  assert.equal(codex.calls[0].command, process.execPath);
  assert.equal(codex.calls[0].args[0], 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js');
});

test('write explains a missing CLI, a failed run and an answer that is not JSON', async () => {
  const missing = createEngine({ askJson: async () => ({}), stop: fakeStop, codexPath: () => null, spawn: fakeCodex().spawn });
  await assert.rejects(missing.write({ prompt: 'x', schema: SCHEMA }), { code: 'ENGINE_SETUP', message: /codex login/ });
  const failed = createEngine({ askJson: async () => ({}), stop: fakeStop, codexPath: 'codex.exe', spawn: fakeCodex({ code: 1, stderr: 'line one\nYou have hit your usage limit.' }).spawn });
  await assert.rejects(failed.write({ prompt: 'x', schema: SCHEMA }), { retryable: true, message: /code 1: line one You have hit your usage limit\./ });
  const echoed = [
    'OpenAI Codex v0.171.0',
    '--------',
    'workdir: C:\\Temp',
    '--------',
    'user',
    'CONFIDENTIAL CLIENT EMAIL BODY '.repeat(20),
    'ERROR: You’ve hit your usage limit. Try again at 5:38 AM.',
    'ERROR: You’ve hit your usage limit. Try again at 5:38 AM.',
  ].join('\n');
  const rateLimited = createEngine({ askJson: async () => ({}), stop: fakeStop, codexPath: 'codex.exe', spawn: fakeCodex({ code: 1, stderr: echoed }).spawn });
  await assert.rejects(rateLimited.write({ prompt: 'secret', schema: SCHEMA }), (error) => {
    assert.equal(error.retryable, true);
    assert.doesNotMatch(error.message, /CONFIDENTIAL/);
    assert.match(error.message, /ERROR: You’ve hit your usage limit/);
    return true;
  });
  const permanent = createEngine({ askJson: async () => ({}), stop: fakeStop, codexPath: 'codex.exe', spawn: fakeCodex({ code: 1, stderr: 'ERROR: Invalid JSON schema' }).spawn });
  await assert.rejects(permanent.write({ prompt: 'x', schema: SCHEMA }), (error) => error.retryable !== true && /Invalid JSON schema/.test(error.message));
  const garbled = createEngine({ askJson: async () => ({}), stop: fakeStop, codexPath: 'codex.exe', spawn: fakeCodex({ answer: 'Sure! Here is your email:' }).spawn });
  await assert.rejects(garbled.write({ prompt: 'x', schema: SCHEMA }), /wasn’t the JSON/);
  await assert.rejects(garbled.write({ prompt: 'x' }), TypeError);
});

test('write stops Codex when the job is stopped or takes too long', async () => {
  const stopped = createEngine({ askJson: async () => ({}), stop: fakeStop, codexPath: 'codex.exe', spawn: fakeCodex({ hang: true }).spawn });
  const controller = new AbortController();
  const pending = stopped.write({ prompt: 'x', schema: SCHEMA, signal: controller.signal });
  setImmediate(() => controller.abort(new Error('Stopped by you.')));
  await assert.rejects(pending, /Stopped by you\./);
  const midRun = new AbortController();
  const running = fakeCodex({ hang: true, onStart: () => midRun.abort(new Error('Stopped mid-run.')) });
  const live = createEngine({ askJson: async () => ({}), stop: fakeStop, codexPath: 'codex.exe', spawn: running.spawn });
  await assert.rejects(live.write({ prompt: 'x', schema: SCHEMA, signal: midRun.signal }), /Stopped mid-run\./);
  assert.equal(running.calls.length, 1, 'Codex had started before the stop');
  const slow = createEngine({ askJson: async () => ({}), stop: fakeStop, codexPath: 'codex.exe', spawn: fakeCodex({ hang: true }).spawn, timeoutMs: 20 });
  await assert.rejects(slow.write({ prompt: 'x', schema: SCHEMA }), { retryable: true, message: /too long/ });
});

test('classify uses the local model', async () => {
  const engine = createEngine({ askJson: async ({ prompt }) => ({ label: prompt === 'invoice' ? 'admin' : 'other' }), codexPath: null });
  assert.deepEqual(await engine.classify({ prompt: 'invoice', schema: {} }), { label: 'admin' });
});

test('findCodex prefers the profile path, then PATH, then the Codex app', () => {
  const none = () => false;
  assert.equal(findCodex({ profile: { engine: { codexPath: 'D:\\codex.exe' } }, exists: (file) => file === 'D:\\codex.exe' }), 'D:\\codex.exe');
  assert.equal(findCodex({ profile: { engine: { codexPath: 'D:\\gone.exe' } }, exists: none }), null, 'a wrong profile path is reported, not guessed around');
  const bin = path.join('C:', 'bin');
  assert.equal(findCodex({ profile: {}, env: { PATH: bin }, exists: (file) => file === path.join(bin, 'codex.exe') }), path.join(bin, 'codex.exe'));
  const npmDir = path.join('C:', 'npm');
  const script = path.join(npmDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  assert.equal(findCodex({ profile: {}, env: { PATH: npmDir }, exists: (file) => [path.join(npmDir, 'codex.cmd'), script].includes(file) }), script);
  if (process.platform === 'win32') {
    const app = path.join('C:', 'Apps', 'Codex');
    const bundled = path.join(app, 'app', 'resources', 'codex.exe');
    assert.equal(findCodex({ profile: {}, env: { PATH: '' }, exists: (file) => file === bundled, run: () => ({ stdout: `${app}\r\n` }) }), bundled);
    assert.equal(findCodex({ profile: {}, env: { PATH: '' }, exists: none, run: () => ({ stdout: '' }) }), null);
  }
});
