// The Inbox page: everything an automation wants to send waits here for a click. It shares the
// dashboard's helpers from app.js ($, api, node, clear, jsonResponse, announce, displayTime,
// nameOf), which load first. app.js calls loadInbox() on every refresh.
const INBOX_STATE_TEXT = {
  awaiting: 'Waiting for you. This one has not been sent.',
  sending: 'Sending…',
  sent: 'Sent',
  discarded: 'Discarded. Nothing was sent.',
  failed: 'Not sent',
};
const META_LABELS = { to: 'To', subject: 'Subject', account: 'From', why: 'Waiting because', platform: 'Platform', when: 'When', file: 'Video', hook: 'Hook', username: 'Comment by', comment: 'Comment', permalink: 'Post' };
const META_HIDDEN = new Set(['messageId', 'leadId', 'step', 'folder', 'pageId', 'commentId', 'mediaId']);
let inboxItems = [];
let inboxLoaded = false;
let inboxFailed = false;
let inboxBusy = '';
let inboxEditing = null;
let inboxKey = '';

async function loadInbox() {
  try {
    const result = await jsonResponse(await api('/api/inbox'));
    inboxItems = Array.isArray(result.items) ? result.items : [];
    inboxFailed = false;
    setInboxCount(Number(result.waiting) || 0);
  } catch { inboxFailed = true; }
  inboxLoaded = true;
  renderInbox();
}

function setInboxCount(waiting) {
  const badge = $('#inbox-count');
  badge.textContent = String(waiting);
  badge.hidden = waiting === 0;
  const button = $('.nav-button[data-view="inbox"]');
  if (waiting) button.setAttribute('aria-label', `Inbox, ${waiting} waiting`);
  else button.removeAttribute('aria-label');
}

function metaList(item) {
  const list = node('dl', 'inbox-meta');
  for (const [key, value] of Object.entries(item.meta ?? {})) {
    if (META_HIDDEN.has(key)) continue;
    const row = node('div', 'inbox-meta-row');
    row.append(node('dt', '', META_LABELS[key] ?? key), node('dd', '', String(value)));
    list.append(row);
  }
  return list;
}

function actionButton(label, className, action, id, disabled) {
  const button = node('button', `button ${className}`, label);
  button.type = 'button';
  button.dataset.inboxAction = action;
  button.dataset.inboxId = String(id);
  button.disabled = disabled;
  return button;
}

function waitingCard(item) {
  const card = node('article', 'group-body draft-body inbox-item');
  card.setAttribute('aria-labelledby', `inbox-title-${item.id}`);
  const head = node('div', 'list-top inbox-head');
  const title = node('strong', '', item.title);
  title.id = `inbox-title-${item.id}`;
  head.append(title, node('time', 'list-time', displayTime(item.createdAt)));
  card.append(head, node('p', 'list-summary', `${nameOf(item.jobId)} · ${item.kind}`), metaList(item));
  const busy = Boolean(inboxBusy);
  if (inboxEditing === item.id) {
    const label = node('label', 'field inbox-editor');
    label.append(node('span', '', 'Text'));
    const area = node('textarea', 'inbox-textarea');
    area.id = `inbox-text-${item.id}`;
    area.value = item.body;
    area.rows = 12;
    label.append(area);
    card.append(label);
    const bar = node('div', 'draft-review');
    bar.append(node('p', 'draft-review-text', 'Editing. Save before you approve.'),
      actionButton(inboxBusy === `edit-${item.id}` ? 'Saving…' : 'Save', 'button-primary', 'save', item.id, busy),
      actionButton('Cancel', 'button-secondary', 'cancel', item.id, busy));
    card.append(bar);
    return card;
  }
  const text = node('pre', 'draft-text', item.body);
  text.setAttribute('aria-label', `Text of ${item.title}`);
  const bar = node('div', 'draft-review');
  bar.dataset.state = item.state;
  bar.append(node('p', 'draft-review-text', INBOX_STATE_TEXT.awaiting),
    actionButton(inboxBusy === `approve-${item.id}` ? 'Sending…' : 'Approve and send', 'button-primary', 'approve', item.id, busy),
    actionButton('Edit', 'button-secondary', 'edit', item.id, busy),
    actionButton('Discard', 'button-destructive', 'discard', item.id, busy));
  card.append(bar, text);
  return card;
}

function decidedRow(item) {
  const row = node('li', 'list-row');
  const dot = node('span', 'state-dot');
  dot.dataset.state = item.state === 'sent' ? 'succeeded' : item.state === 'failed' ? 'failed' : 'cancelled';
  dot.setAttribute('aria-hidden', 'true');
  const copy = node('div', 'list-copy');
  const top = node('div', 'list-top');
  top.append(node('strong', '', `${item.title} · ${INBOX_STATE_TEXT[item.state] ?? item.state}`), node('time', 'list-time', displayTime(item.updatedAt)));
  copy.append(top, node('p', 'list-summary', [nameOf(item.jobId), item.note].filter(Boolean).join(' · ')));
  row.append(dot, copy);
  return row;
}

function renderInbox() {
  const waiting = inboxItems.filter((item) => item.state === 'awaiting');
  const decided = inboxItems.filter((item) => item.state !== 'awaiting');
  // Redrawing while someone types would wipe the textarea, so only redraw on a real change.
  const key = JSON.stringify([inboxLoaded, inboxFailed, inboxBusy, inboxEditing, inboxItems.map((item) => [item.id, item.state, item.updatedAt])]);
  if (key === inboxKey) return;
  inboxKey = key;
  $('#inbox-waiting-count').textContent = String(waiting.length);
  const list = $('#inbox-waiting');
  clear(list);
  if (!inboxLoaded) list.append(node('p', 'list-empty', 'Loading the inbox…'));
  else if (inboxFailed && !inboxItems.length) list.append(node('p', 'list-empty', 'The inbox couldn’t be loaded. It will be tried again in a moment.'));
  else if (!waiting.length) list.append(node('p', 'list-empty', 'Nothing is waiting. Drafts from your automations land here before anything is sent.'));
  else waiting.forEach((item) => list.append(waitingCard(item)));
  const history = $('#inbox-decided');
  clear(history);
  if (!decided.length) history.append(node('li', 'list-empty', 'Sent and discarded items show up here.'));
  else decided.forEach((item) => history.append(decidedRow(item)));
}

async function inboxAction(action, id) {
  if (inboxBusy) return;
  if (action === 'edit') { inboxEditing = id; renderInbox(); $(`#inbox-text-${id}`)?.focus(); return; }
  if (action === 'cancel') { inboxEditing = null; renderInbox(); return; }
  const item = inboxItems.find((entry) => entry.id === id);
  if (!item) return;
  if (action === 'approve' && !window.confirm(`Send “${item.title}” now?`)) return;
  const endpoint = action === 'save' ? 'edit' : action;
  const body = action === 'save' ? { body: $(`#inbox-text-${id}`).value } : undefined;
  inboxBusy = `${endpoint}-${id}`;
  renderInbox();
  try {
    const options = { method: 'POST' };
    if (body) { options.headers = { 'Content-Type': 'application/json' }; options.body = JSON.stringify(body); }
    const result = await jsonResponse(await api(`/api/inbox/${id}/${endpoint}`, options));
    if (action === 'save') inboxEditing = null;
    announce(result?.summary || 'Done.');
  } catch (error) {
    announce(error.message || 'That didn’t work. Try again.');
  } finally {
    inboxBusy = '';
    await loadInbox();
  }
}

document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-inbox-action]');
  if (button) void inboxAction(button.dataset.inboxAction, Number(button.dataset.inboxId));
});
