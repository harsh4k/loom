// Daily brief: one morning notice with what the mail desk did in the last day, what is waiting
// in the Inbox, and which automations failed. It only reads Loom's own records.
const DAY_MS = 24 * 60 * 60 * 1000;

export function createDailyBriefJob({ readSnapshot, readInbox, notify, nameOf, now = () => Date.now() }) {
  return {
    async run() {
      const since = now() - DAY_MS;
      const sinceIso = new Date(since).toISOString();
      const { runs, events } = readSnapshot();
      const recent = (item) => Date.parse(item.updatedAt ?? item.createdAt ?? '') >= since;
      const inbox = readInbox(sinceIso);
      const sent = Number.isInteger(inbox.sent) ? inbox.sent : inbox.items.filter((item) => item.state === 'sent' && recent(item)).length;
      const failedSends = Number.isInteger(inbox.failed) ? inbox.failed : inbox.items.filter((item) => item.state === 'failed' && recent(item)).length;
      const failedRuns = [...new Set(runs.filter((run) => run.state === 'failed' && recent(run)).map((run) => nameOf(run.jobId)))];
      const eventMailRuns = events.filter((event) => event.jobId === 'mail-desk' && event.state === 'succeeded' && recent(event)).length;
      const storedMailRuns = runs.filter((run) => run.jobId === 'mail-desk' && run.state === 'succeeded' && recent(run))
        .reduce((sum, run) => sum + Math.max(1, Number(run.attempts) || 1), 0);
      const mailRuns = Math.max(eventMailRuns, storedMailRuns);

      const lines = [];
      lines.push(inbox.waiting ? `${inbox.waiting} ${inbox.waiting === 1 ? 'item is' : 'items are'} waiting for you in the Inbox.` : 'Nothing is waiting in the Inbox.');
      if (sent) lines.push(`${sent} ${sent === 1 ? 'email was' : 'emails were'} sent in the last day.`);
      if (failedSends) lines.push(`${failedSends} ${failedSends === 1 ? 'email' : 'emails'} failed to send. Check the Inbox.`);
      if (failedRuns.length) lines.push(`Failed: ${failedRuns.join(', ')}.`);
      else if (mailRuns) lines.push(`The mail desk checked mail ${mailRuns} ${mailRuns === 1 ? 'time' : 'times'}.`);
      const summary = lines.join(' ');
      notify('Loom daily brief', summary);
      return { summary };
    },
  };
}
