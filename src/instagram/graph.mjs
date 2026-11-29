// The only code that talks to Instagram: the official Instagram Graph API for a Business or Creator
// account linked to a Facebook Page (Facebook Login for Business). Nothing here posts on its own;
// publishing and replies run only from an approved Inbox item.
import { readFile, stat } from 'node:fs/promises';
import { RetryableError } from '../errors.mjs';

export const GRAPH_VERSION = 'v23.0';
const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
const UPLOAD = `https://rupload.facebook.com/ig-api-upload/${GRAPH_VERSION}`;
// Reels metrics that replaced `plays` in 2025. Any the API refuses are left out of the answer.
const REEL_METRICS = ['views', 'reach', 'saved', 'shares', 'total_interactions', 'ig_reels_avg_watch_time'];
const HANDLE = /^[A-Za-z0-9._]{1,30}$/;

const wait = (ms, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason ?? new Error('Stopped.')); }, { once: true });
});

export function createInstagram({ token, fetch: fetchImpl = fetch, pollMs = 5000 }) {
  if (!token) throw new Error('Connect Instagram on the Accounts page first.');
  const auth = { Authorization: `OAuth ${token}` };

  async function call(method, url, { form, signal, headers = {}, body } = {}) {
    let response;
    try {
      response = await fetchImpl(url.startsWith('https://') ? url : `${GRAPH}${url}`, {
        method,
        headers: { ...auth, ...headers, ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
        body: form ? new URLSearchParams(form) : body,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new RetryableError('Couldn’t reach Instagram.');
    }
    const value = await response.json().catch(() => ({}));
    if (response.ok && !value?.error) return value;
    const message = String(value?.error?.message ?? value?.debug_info?.message ?? `HTTP ${response.status}`).slice(0, 240);
    // 4, 17, 32, 613: Meta's rate limits. 1 and 2: temporary platform errors.
    if (response.status >= 500 || response.status === 429 || [1, 2, 4, 17, 32, 613].includes(value?.error?.code)) {
      throw new RetryableError(`Instagram is busy right now: ${message}`);
    }
    const error = new Error(`Instagram refused the request: ${message}`);
    error.status = response.status;
    error.code = value?.error?.code;
    throw error;
  }

  let me = null;
  // The Instagram account linked to the first Facebook Page that has one.
  async function account({ signal } = {}) {
    if (me) return me;
    const pages = await call('GET', '/me/accounts?fields=instagram_business_account{id,username}', { signal });
    const linked = (pages.data ?? []).map((page) => page.instagram_business_account).find((item) => item?.id);
    if (!linked) throw new Error('No Instagram Business or Creator account is linked to a Facebook Page this key can see.');
    me = { id: String(linked.id), username: String(linked.username ?? '') };
    return me;
  }

  const MEDIA_FIELDS = 'id,caption,media_type,media_product_type,permalink,timestamp,like_count,comments_count';
  async function recentMedia({ limit = 25, signal } = {}) {
    const { id } = await account({ signal });
    const result = await call('GET', `/${id}/media?fields=${MEDIA_FIELDS}&limit=${Math.min(limit, 50)}`, { signal });
    return result.data ?? [];
  }

  // {} when the media has no insights (too new, not a reel, or the account lacks the permission).
  async function insights(mediaId, { signal } = {}) {
    try {
      const result = await call('GET', `/${encodeURIComponent(mediaId)}/insights?metric=${REEL_METRICS.join(',')}`, { signal });
      return Object.fromEntries((result.data ?? []).map((metric) => [metric.name, Number(metric.values?.[0]?.value ?? metric.total_value?.value ?? 0)]));
    } catch (error) {
      if (error instanceof RetryableError || signal?.aborted) throw error;
      return {};
    }
  }

  // Another public Business or Creator account's profile and recent posts (Business Discovery).
  async function discover(handle, { limit = 25, signal } = {}) {
    if (!HANDLE.test(handle)) throw new RangeError(`“${handle}” isn’t an Instagram username.`);
    const { id } = await account({ signal });
    const fields = `business_discovery.username(${handle}){username,followers_count,media.limit(${limit}){caption,like_count,comments_count,media_product_type,permalink,timestamp}}`;
    const result = await call('GET', `/${id}?fields=${encodeURIComponent(fields)}`, { signal });
    const found = result.business_discovery ?? {};
    return { username: found.username ?? handle, followers: Number(found.followers_count ?? 0), media: found.media?.data ?? [] };
  }

  async function comments(mediaId, { signal } = {}) {
    const result = await call('GET', `/${encodeURIComponent(mediaId)}/comments?fields=id,text,username,timestamp&limit=50`, { signal });
    return result.data ?? [];
  }

  const reply = (commentId, message, { signal } = {}) => call('POST', `/${encodeURIComponent(commentId)}/replies`, { form: { message }, signal });

  // Uploads a local video as a Reel and publishes it. Returns the published media id.
  async function publishReel({ file, caption, signal, onContainer = () => {} }) {
    const { id } = await account({ signal });
    const { size } = await stat(file);
    const container = await call('POST', `/${id}/media`, { form: { media_type: 'REELS', upload_type: 'resumable', caption }, signal });
    onContainer(container.id);
    await call('POST', `${UPLOAD}/${encodeURIComponent(container.id)}`, {
      headers: { offset: '0', file_size: String(size) }, body: await readFile(file), signal,
    });
    for (let tries = 0; tries < 60; tries++) {
      const status = await call('GET', `/${encodeURIComponent(container.id)}?fields=status_code,status`, { signal });
      if (status.status_code === 'FINISHED') break;
      if (status.status_code === 'ERROR' || status.status_code === 'EXPIRED') throw new Error(`Instagram couldn’t process the video: ${status.status ?? status.status_code}`);
      if (tries === 59) throw new RetryableError('Instagram is still processing the video. Try approving again later.');
      await wait(pollMs, signal);
    }
    const published = await call('POST', `/${id}/media_publish`, { form: { creation_id: container.id }, signal });
    return { mediaId: String(published.id), containerId: String(container.id) };
  }

  return { account, recentMedia, insights, discover, comments, reply, publishReel };
}
