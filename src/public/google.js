// The Gmail part of the Accounts page. Shares the dashboard's helpers from app.js ($, api, node,
// clear, jsonResponse, announce, showError, clearError), which load first.
let gmail = null;
let editingGmailApp = false;
let gmailBusy = false;

async function loadGmail() {
  try { gmail = await jsonResponse(await api('/api/google')); } catch { /* Keep the last known state. */ }
  renderGmail();
}

function renderGmail() {
  const status = $('#gmail-status');
  if (!gmail) { status.textContent = 'Checking…'; return; }
  const accounts = gmail.accounts ?? [];
  const problems = accounts.filter((account) => account.problem);
  status.textContent = !gmail.configured ? 'Not set up. Add your Google OAuth client first.'
    : !accounts.length ? 'OAuth client saved. Connect the Gmail account the mail desk should work on.'
      : problems.length ? `Needs attention: ${problems[0].problem}`
        : `Connected: ${accounts.map((account) => account.email).join(', ')}.`;
  status.classList.toggle('is-problem', problems.length > 0);
  $('#gmail-app-form').hidden = gmail.configured && !editingGmailApp;
  $('#gmail-connect').hidden = !gmail.configured || editingGmailApp;
  const list = $('#gmail-accounts');
  clear(list);
  for (const account of accounts) {
    const row = node('li', 'gmail-account');
    row.append(node('span', 'gmail-address', account.email));
    const button = node('button', 'button button-destructive', 'Disconnect');
    button.type = 'button';
    button.dataset.gmailDisconnect = account.email;
    button.disabled = gmailBusy;
    button.setAttribute('aria-label', `Disconnect ${account.email}`);
    row.append(button);
    list.append(row);
  }
}

async function gmailAction(endpoint, body, success) {
  if (gmailBusy) return false;
  gmailBusy = true;
  clearError($('#action-alert'));
  renderGmail();
  try {
    gmail = await jsonResponse(await api(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
    editingGmailApp = false;
    announce(success);
    return true;
  } catch (error) {
    showError($('#action-alert'), error.message || 'That didn’t work. Try again.');
    return false;
  } finally { gmailBusy = false; renderGmail(); }
}

// Google sends the browser back with ?google=connected or the reason sign-in stopped.
function showGmailResult() {
  const result = new URLSearchParams(location.search).get('google');
  if (result === null) return;
  history.replaceState(null, '', location.pathname);
  const banner = $('#action-alert');
  if (result === 'connected') {
    banner.classList.replace('banner-error', 'banner-success');
    banner.setAttribute('role', 'status');
    showError(banner, 'Gmail is connected. The mail desk starts on mail that arrives from now on.');
  } else showError(banner, result.slice(0, 300));
  setView('accounts', { focus: false });
}

$('#gmail-app-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  void gmailAction('/api/google/app', { clientId: String(form.get('clientId') ?? '').trim(), clientSecret: String(form.get('clientSecret') ?? '').trim() }, 'Google OAuth client saved.')
    .then((saved) => { if (saved) event.target.reset(); });
});

document.addEventListener('click', (event) => {
  const disconnect = event.target.closest('[data-gmail-disconnect]');
  if (disconnect) {
    const email = disconnect.dataset.gmailDisconnect;
    if (window.confirm(`Disconnect ${email}? The mail desk stops working on it.`)) void gmailAction('/api/google/disconnect', { email }, `${email} disconnected.`);
    return;
  }
  if (event.target.closest('[data-action="gmail-edit-app"]')) {
    editingGmailApp = true;
    renderGmail();
    $('#gmail-app-form input[name="clientId"]').focus();
  }
});

void loadGmail().then(showGmailResult);
