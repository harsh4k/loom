// The Sites panel on the Client site checks page: add a site (checked straight away) or remove
// one. Shares the dashboard's helpers from app.js ($, api, node, clear, jsonResponse, announce,
// showError, clearError, selectedId, refresh), which load first.
let sites = [];
let sitesBusy = false;

async function loadSites() {
  try { sites = (await jsonResponse(await api('/api/sites'))).sites ?? []; } catch { /* Keep the last list. */ }
  renderSites();
}

function renderSites() {
  const panel = $('#site-panel');
  panel.hidden = selectedId !== 'site-checks';
  if (panel.hidden) return;
  $('#site-count').textContent = String(sites.length);
  $('#site-empty').hidden = sites.length > 0;
  $('#site-form button[type="submit"]').disabled = sitesBusy;
  const list = $('#site-list');
  clear(list);
  for (const site of sites) {
    const row = node('li', 'gmail-account');
    const label = node('span', 'gmail-address', site.name);
    label.title = site.url;
    const remove = node('button', 'button button-destructive', 'Remove');
    remove.type = 'button';
    remove.dataset.siteRemove = site.url;
    remove.disabled = sitesBusy;
    remove.setAttribute('aria-label', `Stop checking ${site.name}`);
    row.append(label, node('span', 'site-url', site.url.replace(/^https?:\/\//, '').replace(/\/$/, '')), remove);
    list.append(row);
  }
}

async function siteAction(endpoint, body, success) {
  if (sitesBusy) return false;
  sitesBusy = true;
  clearError($('#action-alert'));
  renderSites();
  try {
    const result = await jsonResponse(await api(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
    sites = result.sites ?? sites;
    announce(typeof success === 'function' ? success(result) : success);
    return true;
  } catch (error) {
    showError($('#action-alert'), error.message || 'That didn’t work. Try again.');
    return false;
  } finally { sitesBusy = false; renderSites(); void refresh(); }
}

$('#site-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  void siteAction('/api/sites', { url: String(form.get('url') ?? '').trim(), name: String(form.get('name') ?? '').trim() },
    (result) => (result.checking ? `${result.added.name} added. Checking it now.` : `${result.added.name} added. It is checked on the next run.`))
    .then((added) => { if (added) event.target.reset(); });
});

document.addEventListener('click', (event) => {
  const remove = event.target.closest('[data-site-remove]');
  if (!remove) return;
  if (window.confirm(`Stop checking ${remove.dataset.siteRemove}?`)) void siteAction('/api/sites/remove', { url: remove.dataset.siteRemove }, 'Site removed.');
});

void loadSites();
