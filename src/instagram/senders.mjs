// How an approved Instagram item leaves the PC. The Inbox claims each item before calling these,
// so a reel or a reply goes out at most once; each write is recorded in the change log first.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createNotion, REELS_WRITABLE_FIELDS } from '../notion/client.mjs';
import { createInstagram } from './graph.mjs';

export function createInstagramSenders({ connections, openLedger, fetch: fetchImpl = fetch }) {
  const client = () => {
    const token = connections().token('instagram');
    if (!token) throw new Error('Instagram isn’t connected any more. Connect it on the Accounts page.');
    return createInstagram({ token, fetch: fetchImpl });
  };

  async function postReel({ meta, body, jobId, runId }) {
    const instagram = client();
    const ledger = openLedger();
    try {
      const change = ledger.begin({ runId: runId || 'inbox', jobId: jobId || 'inbox', target: 'instagram-post', targetId: path.basename(meta.folder), field: 'reel', label: `Posted reel: ${meta.hook}`.slice(0, 200), before: null, after: { caption: body.slice(0, 300) } });
      let posted;
      try {
        posted = await instagram.publishReel({ file: meta.file, caption: body });
        ledger.applied(change.id, { after: { mediaId: posted.mediaId } });
      } catch (error) { ledger.failed(change.id, error?.message); throw error; }
      // Marks the folder so reel-edit never cuts it again.
      await writeFile(path.join(meta.folder, 'posted.json'), `${JSON.stringify({ ...posted, at: new Date().toISOString() }, null, 2)}\n`);
      // Best effort: the Notion idea shows it was posted. A Status column without a "Posted" option just stays as it was.
      const notionKey = connections().token('notion');
      if (meta.pageId && notionKey) {
        try { await createNotion({ token: notionKey, databaseId: null, writableFields: REELS_WRITABLE_FIELDS, fetch: fetchImpl }).updatePage(meta.pageId, { Status: 'Posted' }); } catch { /* Status option missing. */ }
      }
      return { summary: `Posted to Instagram (media ${posted.mediaId}).` };
    } finally { ledger.close(); }
  }

  async function postReply({ meta, body, jobId, runId }) {
    const instagram = client();
    const ledger = openLedger();
    try {
      const change = ledger.begin({ runId: runId || 'inbox', jobId: jobId || 'inbox', target: 'instagram-reply', targetId: meta.commentId, field: 'reply', label: `Replied to @${meta.username}`, before: null, after: { reply: body.slice(0, 300) } });
      try {
        const sent = await instagram.reply(meta.commentId, body);
        ledger.applied(change.id, { after: { replyId: sent?.id ?? null } });
      } catch (error) { ledger.failed(change.id, error?.message); throw error; }
      return { summary: `Replied to @${meta.username} on Instagram.` };
    } finally { ledger.close(); }
  }

  return { 'instagram-reel': postReel, 'instagram-reply': postReply };
}
