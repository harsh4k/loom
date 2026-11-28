// Starts each automation at its scheduled time (the profile's time zone), catches up on a slot the PC missed
// while it was off, retries runs that failed for a reason that can pass, and runs the daily backup.
// The hub starts at login and runs all day, so this replaces one Windows task per automation.

import { missingSetup } from './automations.mjs';
import { localDate, shiftedDay, zonedTime } from './dates.mjs';
import { getProfile } from './profile.mjs';

const MINUTE = 60 * 1000;

// For a schedule that repeats through the day ({ everyMinutes, from, to }): today's date when
// `now` is inside the window, else null. One run per day carries all of that day's repeats.
export function intervalWindow(schedule, now, timeZone = getProfile().timeZone) {
  if (!schedule || !Number.isInteger(schedule.everyMinutes) || schedule.everyMinutes < 5) return null;
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
  if ((schedule.from && clock < schedule.from) || (schedule.to && clock >= schedule.to)) return null;
  return { date: localDate(now, timeZone) };
}

// The most recent scheduled moment at or before `now`, looking back up to 8 days.
export function latestSlot(schedule, now, timeZone = getProfile().timeZone) {
  if (!schedule || !Array.isArray(schedule.days) || !/^\d{2}:\d{2}$/.test(schedule.time ?? '')) return null;
  const [hour, minute] = schedule.time.split(':').map(Number);
  for (let back = 0; back <= 8; back++) {
    const day = shiftedDay(now, -back, timeZone);
    if (!schedule.days.includes(day.weekday)) continue;
    const at = zonedTime({ ...day, hour, minute }, timeZone);
    if (at <= now) return { at, date: day.date };
  }
  return null;
}

export function createScheduler({
  automations,
  queue,
  store,
  settings,
  notify = () => {},
  backup = null,
  now = () => new Date(),
  tickMs = 30_000,
  catchUpMs = 12 * 60 * MINUTE,
  retryDelayMs = 15 * MINUTE,
  maxAttempts = 3,
  log = () => {},
  // Whether an automation can run beyond its profile settings (for example, an account is connected).
  isReady = () => true,
}) {
  const retries = new Map(); // runId -> { dueAt, jobId }
  const notified = new Map(); // jobId -> date of its last failure notice, for repeating jobs
  const finishedAt = new Map(); // jobId -> when its last run ended, on this scheduler's clock
  let timer = null;
  let backingUp = false;
  const nameOf = (jobId) => automations.find((item) => item.id === jobId)?.name ?? jobId;
  const scheduled = () => automations.filter((item) => item.status === 'active' && item.schedule);

  function tick() {
    const current = now();
    if (!queue.snapshot().paused) {
      for (const automation of scheduled()) {
        if (!settings.isEnabled(automation.id) || missingSetup(automation).length || !isReady(automation)) continue;
        if (automation.schedule.everyMinutes) { repeat(automation, current); continue; }
        const slot = latestSlot(automation.schedule, current);
        if (!slot || current - slot.at > catchUpMs) continue;
        if (store.findRun(automation.id, slot.date)) continue;
        try {
          queue.enqueue(automation.id, slot.date);
          log(`Scheduled ${automation.id} for ${slot.date}.`);
        } catch (error) {
          if (error?.code !== 'ERR_DUPLICATE_RUN') log(`Could not schedule ${automation.id}: ${error?.message}`);
        }
      }
      for (const [runId, retry] of retries) {
        if (retry.dueAt > current) continue;
        retries.delete(runId);
        if (!settings.isEnabled(retry.jobId)) continue;
        try { queue.retry(runId); } catch (error) { log(`Could not retry ${runId}: ${error?.message}`); }
      }
    }
    if (backup && !backingUp) {
      backingUp = true;
      void Promise.resolve().then(backup).catch((error) => log(`Backup failed: ${error?.message}`)).finally(() => { backingUp = false; });
    }
  }

  // A repeating job: the day's first run, then the same run again once it has rested long enough.
  function repeat(automation, current) {
    const window = intervalWindow(automation.schedule, current);
    if (!window) return;
    const run = store.findRun(automation.id, window.date);
    try {
      if (!run) { queue.enqueue(automation.id, window.date); return; }
      const finished = ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(run.state);
      const endedAt = finishedAt.get(automation.id) ?? Date.parse(run.updatedAt);
      if (finished && !retries.has(run.runId) && current - endedAt >= automation.schedule.everyMinutes * MINUTE) {
        queue.retry(run.runId, { anyFinished: true });
      }
    } catch (error) {
      if (error?.code !== 'ERR_DUPLICATE_RUN') log(`Could not schedule ${automation.id}: ${error?.message}`);
    }
  }

  // Wired to the queue's onSettled.
  function onSettled({ run, state, retryable }) {
    finishedAt.set(run.jobId, now().valueOf());
    if (state !== 'failed') return;
    const repeating = automations.find((item) => item.id === run.jobId)?.schedule?.everyMinutes;
    // A repeating job's next turn is its retry.
    if (retryable && !repeating && (run.attempts ?? 1) < maxAttempts) {
      retries.set(run.runId, { dueAt: new Date(now().valueOf() + retryDelayMs), jobId: run.jobId });
      return;
    }
    // A job that repeats all day sends one failure notice a day, not one every half hour.
    if (repeating) {
      if (notified.get(run.jobId) === run.date) return;
      notified.set(run.jobId, run.date);
    }
    const saved = store.getSnapshot().runs.find((item) => item.runId === run.runId);
    notify(`${nameOf(run.jobId)} failed`, saved?.summary ?? 'The run failed. Open the hub for details.');
  }

  return {
    tick,
    onSettled,
    pendingRetries: () => [...retries].map(([runId, retry]) => ({ runId, ...retry })),
    start() {
      if (timer) return;
      tick();
      timer = setInterval(tick, tickMs);
      timer.unref?.();
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}
