// github-client.js — the page-neutral GitHub REST client.
//
// Extracted from js/github.js (the roster adapter) so the twink planner
// (twink.html) can share exactly the same choke point: every call to
// api.github.com goes through ghApi(), it is the one place that attaches
// the PAT, it never sends the token anywhere else, and it shape-checks
// owner/repo before a URL is assembled. Nothing in this module knows
// about the roster, characters.json, or any page's DOM.
//
// github.js re-exports ghConfig, ghApi, ghMessage, ghHasPat, ghUserLogin,
// resetGhLoginCache, isOwnerRepoShape and OWNER_REPO_RE from here, so
// existing imports keep working unchanged. The PAT config lives under the
// one key `wow_gh_config` (pi-warden.md) and is shared by both pages.

export let ghConfig = JSON.parse(localStorage.getItem('wow_gh_config') || 'null') || {
  owner: '',
  repo: '',
  branch: 'main',
  token: ''
};

// The GitHub REST origin. Nothing in this module may fetch any other host with the PAT.
export const GH_API = 'https://api.github.com';

// Replace the config and persist it. Exported so adapters never have to
// reassign the binding behind ghApi's back.
export function setGhConfig(next) {
  ghConfig = {
    owner: typeof next?.owner === 'string' ? next.owner : '',
    repo: typeof next?.repo === 'string' ? next.repo : '',
    branch: typeof next?.branch === 'string' && next.branch !== '' ? next.branch : 'main',
    token: typeof next?.token === 'string' ? next.token : '',
  };
  localStorage.setItem('wow_gh_config', JSON.stringify(ghConfig));
  return ghConfig;
}

// ---------- the one GitHub API helper ----------

// The origin can never move: every URL is GH_API plus a path that starts with '/', so even a
// hostile repo or branch value stays on api.github.com. This guard is the second belt — the path
// is also restricted to path- and query-safe characters, so a value that tried to reach a
// different endpoint by way of a fragment or a stray backslash is refused before fetch().
const GH_PATH_RE = /^\/[A-Za-z0-9\-._~/?&=%]*$/;

// ghApi(path, opts) -> {ok, status, data}. Never throws and never rejects: a review
// commit needs to tell 409 (upstream moved) apart from 403 (PAT missing actions:write),
// so the status code is returned rather than flattened into an exception. No response
// body is trusted here — callers pick the fields they use, and every string they render
// is escaped at the point of use.
export async function ghApi(path, opts = {}) {
  if (!GH_PATH_RE.test(path)) {
    return { ok: false, status: 0, data: null, error: 'bad-path', message: 'Refusing to call an unexpected GitHub path.' };
  }
  if (!ghConfig.owner || !ghConfig.repo) {
    return { ok: false, status: 0, data: null, error: 'no-repo' };
  }
  // Shape-checked here, at the one choke point, so no caller can reach fetch() with a value
  // that changes which endpoint is called. Nothing is sent on a bad shape.
  if (!isOwnerRepoShape(ghConfig.owner) || !isOwnerRepoShape(ghConfig.repo)) {
    return { ok: false, status: 0, data: null, error: 'bad-repo',
      message: 'The configured owner/repo is not a valid GitHub name — open ⚙️ Settings and set them again.' };
  }
  const headers = { 'Accept': 'application/vnd.github.v3+json' };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (ghConfig.token) headers['Authorization'] = `token ${ghConfig.token}`;

  let res;
  try {
    // `cache: 'no-store'` is load-bearing, not a performance footnote. GitHub answers an API GET
    // with `Cache-Control: private, max-age=60`, and an HTTP cache is keyed on the full URL: the
    // Contents read this module needs is `GET …/characters.json?ref=main`, while the write is
    // `PUT …/characters.json`, so this browser's own commit does not evict its own read entry
    // (RFC 9111 §4.4 invalidates the effective request URI of the PUT, which is a different key).
    // Without opting out, the read that backs both the fresh-sha base and the drift comparison
    // keeps returning the pre-commit copy for the rest of the max-age window, every later edit then
    // compares that snapshot against a baseline that has already advanced, and the user is told
    // "roster changed upstream — pull first" for a change this browser itself made. The same stale
    // read would credit a run list that predates the dispatch and a login that is not the token's.
    res = await fetch(`${GH_API}${path}`, {
      method: opts.method || 'GET',
      headers,
      cache: 'no-store',
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
    });
  } catch (err) {
    return { ok: false, status: 0, data: null, error: 'network', message: `Could not reach GitHub (${err && err.name ? err.name : 'network error'}).` };
  }

  let data = null;
  try {
    data = await res.json();
  } catch (err) {
    data = null;   // 204 No Content, or a non-JSON error page
  }
  const status = Number(res.status);
  return { ok: status >= 200 && status < 300, status: Number.isFinite(status) ? status : 0, data };
}

// GitHub's own login and repository name shape (alphanumerics plus the . _ - a repository
// name may carry), anchored, so a configured owner/repo can only ever be a path segment. The
// origin was already immovable (every URL is GH_API plus a path), but `..` or `?` in a repo
// name could steer the *endpoint* while still looking same-origin, so the value is checked
// before a URL is assembled rather than classified afterwards.
export const OWNER_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;

export function isOwnerRepoShape(value) {
  return typeof value === 'string' && OWNER_REPO_RE.test(value);
}

// The shortest human-readable explanation GitHub gave, with a status fallback. Returned
// as text: the caller renders it through the toast (textContent) or escapeHtml.
export function ghMessage(res) {
  const message = res && res.data && typeof res.data.message === 'string' ? res.data.message.trim() : '';
  return message === '' ? (res && res.status ? `HTTP ${res.status}` : 'no response from GitHub') : message;
}

// A PAT plus a configured repo is what every write path needs; the review actions are not
// even rendered without it, and each handler re-checks it as a belt for the disabled button.
export function ghHasPat() {
  return Boolean(ghConfig.owner && ghConfig.repo && ghConfig.token);
}

// ---------- reviewer identity ----------

// The login of the PAT's owner. Cached in memory only — an audit field that names the
// wrong person is worse than one that is missing, so it is never guessed from localStorage
// and never derived from the roster.
let cachedLogin = null;

export function resetGhLoginCache() {
  cachedLogin = null;
}

export async function ghUserLogin() {
  if (cachedLogin !== null) return cachedLogin;
  if (!ghConfig.token) return null;
  const res = await ghApi('/user');
  const login = res.ok && res.data && typeof res.data.login === 'string' ? res.data.login.trim() : '';
  if (login === '') return null;
  cachedLogin = login;
  return cachedLogin;
}

// ---------- Contents API text helpers ----------

// The Contents API returns base64 with a MIME newline every 60 characters. A
// truncated or non-UTF-8 body produces '' ("unreadable") rather than a
// half-parsed file.
export function decodeContentsText(data) {
  const encoded = data && typeof data.content === 'string' ? data.content : '';
  if (encoded === '') return '';
  try {
    return decodeURIComponent(escape(atob(encoded.replace(/\s/g, ''))));
  } catch (err) {
    return '';
  }
}

// The inverse of decodeContentsText: UTF-8-safe base64 for a Contents PUT.
export function encodeContentsText(text) {
  return btoa(unescape(encodeURIComponent(String(text))));
}

// Keys sorted, so "the same value" means the same JSON value rather than the same bytes: a
// re-serialised document must not look like drift because one key moved or the indent changed.
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

export function valuesSemanticallyEqual(a, b) {
  return canonicalJson(a) === canonicalJson(b);
}
