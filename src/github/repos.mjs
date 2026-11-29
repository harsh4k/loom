// Reads the profile's GitHub repos: the list, and on demand each repo's languages and manifest files,
// which is what the tech stack is built from. Public repos need no key; a key adds private ones.
import { createJsonClient, HttpStatusError } from '../http.mjs';
import { getProfile, need } from '../profile.mjs';

export const githubUser = () => need(getProfile().github.user, 'github.user');
const MANIFESTS = ['package.json', 'Cargo.toml', 'requirements.txt', 'pyproject.toml'];

export function canonicalRepoUrl(value) {
  if (typeof value !== 'string') return null;
  const match = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?(?:[?#].*)?$/i.exec(value.trim());
  return match ? `https://github.com/${match[1]}/${match[2]}`.toLowerCase() : null;
}

export function createGitHub({ token = null, user = githubUser(), fetch: fetchImpl = fetch } = {}) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'loom-automation-hub', 'X-GitHub-Api-Version': '2022-11-28' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const request = createJsonClient({ service: 'GitHub', base: 'https://api.github.com', headers, fetch: fetchImpl });
  // GitHub's secondary rate limit punishes bursts, so at most 6 requests are in flight per client,
  // however many repos and lookups run in parallel above this.
  let active = 0;
  const waiting = [];
  async function api(...args) {
    // A finishing request hands its slot straight to the next waiter, so the count never overshoots.
    if (active >= 6) await new Promise((resolve) => waiting.push(resolve));
    else active++;
    try { return await request(...args); } finally {
      const next = waiting.shift();
      if (next) next(); else active--;
    }
  }

  async function listRepos({ signal, includeForks = false, mostRecentlyPushed = false } = {}) {
    const repos = [];
    for (let page = 1; page <= 10; page++) {
      const listing = token ? '/user/repos?affiliation=owner' : `/users/${user}/repos?type=owner`;
      const order = mostRecentlyPushed ? '&sort=pushed&direction=desc' : '';
      const route = `${listing}&per_page=100&page=${page}${order}`;
      const batch = await api('GET', route, { signal });
      if (!Array.isArray(batch)) throw new Error('GitHub sent an unexpected repo list.');
      repos.push(...batch);
      if (batch.length < 100) break;
    }
    return repos.filter((repo) => includeForks || !repo.fork).map((repo) => ({
      name: String(repo.name),
      fullName: String(repo.full_name),
      url: canonicalRepoUrl(repo.html_url),
      htmlUrl: String(repo.html_url),
      description: typeof repo.description === 'string' ? repo.description.trim() : '',
      homepage: typeof repo.homepage === 'string' ? repo.homepage.trim() : '',
      archived: repo.archived === true,
      private: repo.private === true,
      pushedAt: repo.pushed_at ?? null,
      defaultBranch: repo.default_branch ?? null,
    }));
  }

  // null when GitHub says the repo doesn't exist (or isn't visible without a key).
  async function getRepo(fullName, { signal } = {}) {
    return api('GET', `/repos/${fullName}`, { signal, allow404: true });
  }

  async function languages(fullName, { signal } = {}) {
    return (await api('GET', `/repos/${fullName}/languages`, { signal, allow404: true })) ?? {};
  }

  // The text of a file at the default branch, or null. Public files come from raw.githubusercontent.com,
  // which doesn't count against the API rate limit.
  async function file(fullName, filePath, { signal } = {}) {
    if (token) {
      const body = await api('GET', `/repos/${fullName}/contents/${filePath}`, { signal, allow404: true });
      return body?.content ? Buffer.from(body.content, 'base64').toString('utf8') : null;
    }
    return api('GET', `https://raw.githubusercontent.com/${fullName}/HEAD/${filePath}`, { signal, allow404: true, raw: true });
  }

  async function manifests(fullName, options) {
    const entries = await Promise.all(MANIFESTS.map(async (name) => [name, await file(fullName, name, options)]));
    const found = {};
    for (const [name, text] of entries) {
      if (typeof text === 'string' && text.length < 200_000) found[name] = text;
    }
    return found;
  }

  async function readme(fullName, options = {}) {
    if (token) {
      const body = await api('GET', `/repos/${fullName}/readme`, { ...options, allow404: true });
      return body?.content ? Buffer.from(body.content, 'base64').toString('utf8') : null;
    }
    for (const name of ['README.md', 'readme.md', 'Readme.md', 'README']) {
      const text = await file(fullName, name, options);
      if (typeof text === 'string') return text;
    }
    return null;
  }

  // The first line of each of the latest commit messages.
  async function commitMessages(fullName, { signal, count = 20 } = {}) {
    const body = await api('GET', `/repos/${fullName}/commits?per_page=${count}`, { signal, allow404: true });
    return Array.isArray(body) ? body.map((item) => String(item?.commit?.message ?? '').split('\n')[0].trim()).filter(Boolean) : [];
  }

  // When a file last changed on the default branch, or null.
  async function lastChanged(fullName, filePath, { signal } = {}) {
    const body = await api('GET', `/repos/${fullName}/commits?path=${encodeURIComponent(filePath)}&per_page=1`, { signal, allow404: true });
    return Array.isArray(body) && body[0] ? (body[0].commit?.committer?.date ?? body[0].commit?.author?.date ?? null) : null;
  }

  // At most 10 pages (1,000 items) per list, so one huge repo cannot stall the review.
  async function* reviewPages(route, query, signal) {
    for (let page = 1; page <= 10; page++) {
      const params = new URLSearchParams({ ...query, per_page: '100', page: String(page) });
      const batch = await api('GET', `${route}?${params}`, { signal });
      if (!Array.isArray(batch)) throw new Error('GitHub sent an unexpected activity list.');
      yield batch;
      if (batch.length < 100) return;
    }
  }

  // 409: the repo has no commits yet. 410: the repo has issues turned off.
  const emptyRepo = (error) => error instanceof HttpStatusError && error.status === 409;
  const featureOff = (error) => error instanceof HttpStatusError && error.status === 410;
  const shortText = (value) => String(value ?? '').trim().slice(0, 240);

  async function recentCommits(base, { since, until, signal }) {
    const commits = { count: 0, messages: [] };
    try {
      for await (const batch of reviewPages(`${base}/commits`, { since, until }, signal)) {
        commits.count += batch.length;
        for (const item of batch) {
          if (commits.messages.length === 5) break;
          const message = shortText(item.commit?.message?.split('\n')[0]);
          if (message) commits.messages.push(message);
        }
      }
    } catch (error) {
      if (!emptyRepo(error) || commits.count) throw error;
    }
    return commits;
  }

  async function openWork(base, signal) {
    const issues = { count: 0, titles: [] };
    const pullRequests = { count: 0, titles: [] };
    try {
      for await (const batch of reviewPages(`${base}/issues`, { state: 'open' }, signal)) {
        for (const item of batch) {
          const group = item.pull_request ? pullRequests : issues;
          group.count++;
          if (group.titles.length < 5 && item.title) group.titles.push(shortText(item.title));
        }
      }
    } catch (error) {
      if (!featureOff(error) || issues.count || pullRequests.count) throw error;
    }
    return { issues, pullRequests };
  }

  async function oldBranches(base, cutoff, signal) {
    const names = [];
    const tipDates = new Map();
    for await (const batch of reviewPages(`${base}/branches`, {}, signal)) {
      for (let offset = 0; offset < batch.length; offset += 10) {
        const chunk = batch.slice(offset, offset + 10);
        const unseen = [...new Set(chunk.map(({ commit }) => commit.sha).filter((sha) => !tipDates.has(sha)))];
        await Promise.all(unseen.map(async (sha) => {
          const tip = await api('GET', `${base}/git/commits/${encodeURIComponent(sha)}`, { signal });
          tipDates.set(sha, Date.parse(tip.committer?.date));
        }));
        for (const { name, commit } of chunk) {
          if (tipDates.get(commit.sha) <= cutoff) names.push(name);
          if (names.length === 5) return names;
        }
      }
    }
    return names;
  }

  async function latestActionsConclusion(base, defaultBranch, signal) {
    const query = new URLSearchParams({ branch: defaultBranch, per_page: '1' });
    let result;
    try {
      result = await api('GET', `${base}/actions/runs?${query}`, { signal, allow404: true });
    } catch (error) {
      if (error instanceof HttpStatusError && error.status === 403) return 'none';
      throw error;
    }
    if (!result) return 'none';
    if (!Array.isArray(result?.workflow_runs)) throw new Error('GitHub sent an unexpected workflow run list.');
    const conclusion = result.workflow_runs[0]?.conclusion;
    return conclusion === 'success' || conclusion === 'failure' ? conclusion : 'none';
  }

  async function reviewActivity(repo, { since, until, branchCutoff, signal }) {
    const base = `/repos/${repo.fullName}`;
    const [commits, work, ci, staleBranches, readmeChangedAt] = await Promise.all([
      recentCommits(base, { since, until, signal }),
      openWork(base, signal),
      latestActionsConclusion(base, repo.defaultBranch, signal),
      oldBranches(base, branchCutoff, signal),
      lastChanged(repo.fullName, 'README.md', { signal }).catch((error) => {
        if (!emptyRepo(error)) throw error;
        return null;
      }),
    ]);
    return { commits, ...work, ci, staleBranches, readmeChangedAt };
  }

  // A file's text and sha through the contents API (needs a key for writing, not for reading).
  async function getContent(fullName, filePath, { signal } = {}) {
    const body = await api('GET', `/repos/${fullName}/contents/${filePath}`, { signal, allow404: true });
    if (!body || Array.isArray(body)) return null;
    return { sha: body.sha, text: Buffer.from(body.content ?? '', 'base64').toString('utf8') };
  }

  async function listDirectory(fullName, dirPath, { signal } = {}) {
    const body = await api('GET', `/repos/${fullName}/contents/${dirPath}`, { signal, allow404: true });
    return Array.isArray(body) ? body.map((entry) => ({ name: String(entry.name), type: entry.type })) : [];
  }

  // Commits one file. `sha` is the version being replaced, so a file changed meanwhile is refused.
  // `bytes` commits a binary file (an image) instead of `text`.
  async function putContent(fullName, filePath, { text, bytes, sha, message, signal }) {
    if (!token) throw new Error('Add a GitHub key on the Accounts page to let the hub update your portfolio.');
    const content = bytes ? Buffer.from(bytes).toString('base64') : Buffer.from(text, 'utf8').toString('base64');
    const body = await api('PUT', `/repos/${fullName}/contents/${filePath}`, {
      signal, body: { message, content, ...(sha ? { sha } : {}) },
    });
    return { sha: body?.content?.sha ?? null, commit: body?.commit?.sha ?? null, url: body?.commit?.html_url ?? null };
  }

  return { listRepos, getRepo, languages, file, manifests, readme, commitMessages, lastChanged, reviewActivity, getContent, listDirectory, putContent };
}
