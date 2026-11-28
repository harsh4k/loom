// Client site list routes: list, add (and check it straight away) and remove. `http` carries the
// server's own helpers so these follow the same origin and body rules.
export async function handleSites(req, res, pathname, { siteList, queue, port, http, checkNow }) {
  const { HttpError, sendJson, checkOrigin, jsonBody } = http;
  if (pathname !== '/api/sites' && pathname !== '/api/sites/remove') return false;
  if (pathname === '/api/sites' && req.method === 'GET') {
    sendJson(res, 200, { sites: siteList.list() });
    return true;
  }
  if (req.method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
  checkOrigin(req, port);
  const body = await jsonBody(req);
  try {
    if (pathname === '/api/sites') {
      const site = await siteList.add({ url: body.url, name: body.name });
      // A new site is checked now, not tomorrow morning; a check already running picks it up next time.
      let checking = false;
      try { checkNow(); checking = true; } catch { /* Already queued or running. */ }
      sendJson(res, 200, { sites: siteList.list(), added: site, checking });
    } else {
      await siteList.remove(String(body.url ?? ''));
      sendJson(res, 200, { sites: siteList.list() });
    }
  } catch (error) {
    if (error instanceof RangeError) throw new HttpError(400, 'INVALID_SITE', error.message);
    throw error;
  }
  return true;
}
