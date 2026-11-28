// Google sign-in routes: the OAuth client form, Connect, Google's callback and Disconnect.
// `http` carries the server's own helpers so these follow the same origin and body rules.
const DECODE = { quot: '"', apos: "'", amp: '&', lt: '<', gt: '>' };
const plain = (text) => String(text).replace(/&(quot|apos|amp|lt|gt);/g, (match, name) => DECODE[name]).slice(0, 300);

export async function handleGoogle(req, res, url, { google, port, http }) {
  const { HttpError, send, sendJson, checkOrigin, jsonBody } = http;
  const pathname = url.pathname;
  const home = `http://127.0.0.1:${port}/`;
  const redirect = (location) => send(res, 302, '', { Location: location });
  const back = (message) => redirect(`${home}?google=${encodeURIComponent(message)}`);

  if (pathname === '/api/google') {
    if (req.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
    sendJson(res, 200, google.status());
    return true;
  }
  if (pathname === '/api/google/app' || pathname === '/api/google/disconnect') {
    if (req.method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
    checkOrigin(req, port);
    const body = await jsonBody(req);
    try {
      sendJson(res, 200, pathname === '/api/google/app'
        ? await google.saveApp({ clientId: String(body.clientId ?? '').trim(), clientSecret: String(body.clientSecret ?? '').trim() })
        : await google.disconnect(String(body.email ?? '').trim().toLowerCase()));
    } catch (error) {
      if (error instanceof RangeError) throw new HttpError(400, 'INVALID_CREDENTIALS', error.message);
      throw error;
    }
    return true;
  }
  if (pathname !== '/google/connect' && pathname !== '/google/callback') return false;
  if (req.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
  if (pathname === '/google/connect') {
    try { redirect(google.startConnect()); }
    catch (error) {
      if (error instanceof RangeError) { back(error.message); return true; }
      throw error;
    }
    return true;
  }
  const denied = url.searchParams.get('error');
  if (denied) { back(`Google sign-in didn’t finish: ${plain(denied)}`); return true; }
  try {
    await google.finishConnect({ code: url.searchParams.get('code'), state: url.searchParams.get('state') ?? '' });
    back('connected');
  } catch (error) {
    back(plain(error?.message ?? 'Sign-in failed.'));
  }
  return true;
}
