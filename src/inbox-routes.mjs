// The inbox API: list items, and approve, discard or edit one. `http` carries the server's own
// helpers (errors, JSON replies, origin and body checks) so every route follows the same rules.
const EDIT_BODY_LIMIT = 64 * 1024;
const STATUS_BY_CODE = { NOT_FOUND: 404, ALREADY_DECIDED: 409, BUSY: 409, NOT_WAITING: 409, NO_SENDER: 409 };

export async function handleInbox(req, res, pathname, { inbox, reviewer, port, http }) {
  const { HttpError, sendJson, checkOrigin, jsonBody, emptyBody } = http;
  if (pathname === '/api/inbox') {
    if (req.method !== 'GET') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
    sendJson(res, 200, { waiting: inbox.waitingCount(), items: inbox.list() });
    return true;
  }
  const match = /^\/api\/inbox\/(\d{1,12})\/(approve|discard|edit)$/.exec(pathname);
  if (!match) return false;
  if (req.method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
  checkOrigin(req, port);
  const id = Number(match[1]);
  const action = match[2];
  let body;
  if (action === 'edit') {
    ({ body } = await jsonBody(req, EDIT_BODY_LIMIT));
    if (typeof body !== 'string') throw new HttpError(400, 'INVALID_BODY', 'Send the new text as "body".');
  } else await emptyBody(req);
  try {
    const outcome = action === 'edit' ? reviewer.edit(id, body) : await reviewer[action](id);
    sendJson(res, 200, outcome);
  } catch (error) {
    const status = STATUS_BY_CODE[error?.code];
    if (status) throw new HttpError(status, error.code, error.message);
    throw error;
  }
  return true;
}
