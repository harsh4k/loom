import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDailyBriefJob } from '../src/jobs/daily-brief.mjs';
import { createQueue } from '../src/queue.mjs';
import { createScheduler, intervalWindow } from '../src/scheduler.mjs';
import { openSettings } from '../src/settings.mjs';
import { openStore } from '../src/store.mjs';

const ist = (date, time) => new Date(`${date}T${time}:00+05:30`);
const EVERY_30 = { everyMinutes: 30, from: '07:00', to: '23:00', label: '' };

test('a repeating schedule is open only inside its hours', () => {
  assert.equal(intervalWindow(EVERY_30, ist('2026-11-28', '06:59'), 'Asia/Kolkata'), null);
  assert.deepEqual(intervalWindow(EVERY_30, ist('2026-11-28', '07:00'), 'Asia/Kolkata'), { date: '2026-11-28' });
  assert.equal(intervalWindow(EVERY_30, ist('2026-11-28', '23:00'), 'Asia/Kolkata'), null);
  assert.equal(intervalWindow({ everyMinutes: 2 }, ist('2026-11-28', '09:00'), 'Asia/Kolkata'), null, 'too frequent is refused');
});

test('the mail desk runs every 30 minutes, only once ready, with one failure notice a day', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loom-repeat-'));
  const store = openStore(path.join(dir, 'hub.sqlite'));
  const settings = openSettings(path.join(dir, 'settings.json'));
  let fail = false;
  let calls = 0;
  const queue = createQueue({ store, jobs: { 'mail-desk': { run: async () => { calls++; if (fail) throw new Error('Gmail is down'); return { summary: 'ok' }; } } } });
  const notices = [];
  let ready = false;
  let now = ist('2026-11-28', '06:30');
  const automations = [{ id: 'mail-desk', name: 'Mail desk', status: 'active', schedule: EVERY_30, needs: [] }];
  const scheduler = createScheduler({ automations, queue, store, settings, now: () => now, isReady: () => ready, notify: (title) => notices.push(title) });
  const settle = async () => { for (let i = 0; i < 200 && (queue.snapshot().activeRun || queue.snapshot().queuedRuns.length); i++) await new Promise((r) => setTimeout(r, 5)); };
  try {
    now = ist('2026-11-28', '08:00');
    scheduler.tick();
    assert.equal(store.getSnapshot().runs.length, 0, 'not scheduled until an account is connected');
    ready = true;
    now = ist('2026-11-28', '06:30');
    scheduler.tick();
    assert.equal(store.getSnapshot().runs.length, 0, 'nothing before 7 AM');

    now = ist('2026-11-28', '08:00');
    scheduler.tick();
    await settle();
    assert.equal(calls, 1);
    now = new Date(Date.parse(store.findRun('mail-desk', '2026-11-28').updatedAt) + 20 * 60_000);
    scheduler.tick();
    await settle();
    assert.equal(calls, 1, 'not again within 30 minutes');
    now = new Date(now.valueOf() + 15 * 60_000);
    scheduler.tick();
    await settle();
    assert.equal(calls, 2, 'again after 30 minutes, as the same day’s run');
    assert.equal(store.getSnapshot().runs.length, 1);

    fail = true;
    for (let round = 0; round < 3; round++) {
      now = new Date(Date.parse(store.findRun('mail-desk', '2026-11-28').updatedAt) + 31 * 60_000);
      scheduler.tick();
      await settle();
      scheduler.onSettled({ run: store.findRun('mail-desk', '2026-11-28'), state: 'failed', retryable: true });
    }
    assert.equal(calls, 5);
    assert.deepEqual(notices, ['Mail desk failed'], 'one notice for the day, not one per failure');
    assert.deepEqual(scheduler.pendingRetries(), [], 'its next turn is the retry');
  } finally {
    queue.destroy();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('the daily brief counts waiting, sent and failed work from the last day', async () => {
  const now = Date.parse('2026-11-28T03:00:00Z');
  const recent = '2026-11-27T20:00:00Z';
  const old = '2026-11-25T20:00:00Z';
  const notices = [];
  const job = createDailyBriefJob({
    now: () => now, notify: (title, body) => notices.push([title, body]), nameOf: (id) => ({ 'weekly-report': 'Weekly report' })[id] ?? id,
    readSnapshot: () => ({
      runs: [{ jobId: 'weekly-report', state: 'failed', updatedAt: recent }, { jobId: 'notion-projects', state: 'failed', updatedAt: old }],
      events: [{ jobId: 'mail-desk', state: 'succeeded', createdAt: recent }],
    }),
    readInbox: () => ({ waiting: 2, items: [{ state: 'sent', updatedAt: recent }, { state: 'sent', updatedAt: old }, { state: 'failed', updatedAt: recent }] }),
  });
  const { summary } = await job.run();
  assert.equal(summary, '2 items are waiting for you in the Inbox. 1 email was sent in the last day. 1 email failed to send. Check the Inbox. Failed: Weekly report.');
  assert.deepEqual(notices, [['Loom daily brief', summary]]);
});
