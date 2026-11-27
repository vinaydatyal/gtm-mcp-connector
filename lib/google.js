/**
 * Everything that talks to Google's OAuth endpoints, plus the one
 * authenticated-request helper every API call in this server goes through.
 *
 * The Tag Manager specifics live in gtm.js; this file knows only about
 * tokens.
 */

import { config } from './config.js';
import { log, nowSec } from './util.js';

const TIMEOUT_MS = 20_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** fetch with a timeout, so a hung upstream cannot pin a request open. */
async function fetchWithTimeout(url, init = {}, timeout = TIMEOUT_MS) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeout);
  try {
    return await fetch(url, { ...init, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read the claims out of an ID token. No signature check is needed: this one
 * came straight from Google's token endpoint over TLS, which is the case RFC
 * 9068 and OpenID Connect both treat as already authenticated.
 * @param {string} idToken
 */
function decodeIdToken(idToken) {
  try {
    const part = idToken.split('.')[1];
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return {};
  }
}

/**
 * Swap an authorization code for tokens.
 * @param {string} code
 */
export async function exchangeGoogleCode(code) {
  const body = new URLSearchParams({
    code,
    client_id: config.google.clientId,
    client_secret: config.google.clientSecret,
    redirect_uri: config.google.redirectUri,
    grant_type: 'authorization_code',
  });
  const r = await fetchWithTimeout(config.google.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new Error(`google token exchange failed (${r.status}): ${json.error || 'unknown'}`);
  }
  const claims = json.id_token ? decodeIdToken(json.id_token) : {};
  return {
    refresh_token: json.refresh_token,
    access_token: json.access_token,
    expires_in: json.expires_in,
    email: claims.email,
    email_verified: claims.email_verified,
  };
}

// ---------------------------------------------------------------------------
// Access token cache
// ---------------------------------------------------------------------------

/**
 * Google access tokens live an hour. Caching them in memory, keyed by the
 * refresh token, saves a round trip on every single tool call. Losing the
 * cache costs one extra request, nothing more.
 * @type {Map<string, {token: string, exp: number}>}
 */
const accessCache = new Map();

/** @param {string} refreshToken */
export async function getGoogleAccessToken(refreshToken) {
  const hit = accessCache.get(refreshToken);
  if (hit && hit.exp > nowSec() + 60) return hit.token;

  const body = new URLSearchParams({
    refresh_token: refreshToken,
    client_id: config.google.clientId,
    client_secret: config.google.clientSecret,
    grant_type: 'refresh_token',
  });
  const r = await fetchWithTimeout(config.google.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) {
    accessCache.delete(refreshToken);
    const detail = json.error_description || json.error || `HTTP ${r.status}`;
    const err = new Error(`Google refused to refresh access: ${detail}`);
    // invalid_grant means the user revoked access or changed their password.
    err.needsReauth = json.error === 'invalid_grant';
    throw err;
  }
  const exp = nowSec() + (Number(json.expires_in) || 3600);
  accessCache.set(refreshToken, { token: json.access_token, exp });
  if (accessCache.size > 500) {
    for (const [k, v] of accessCache) if (v.exp < nowSec()) accessCache.delete(k);
  }
  return json.access_token;
}

// ---------------------------------------------------------------------------
// Staying inside the Tag Manager quota
// ---------------------------------------------------------------------------

/**
 * The Tag Manager API allows 0.25 queries per second per *project*, measured
 * over a sliding 100-second window — 25 requests per 100 seconds — and it
 * answers an exceeded quota with 403, not 429. That is an order of magnitude
 * tighter than the Search Console or Analytics APIs, and a single audit of a
 * busy container is already half a dozen requests.
 *
 * So the client paces itself. Without this, a couple of audits in a row
 * return a 403 that reads exactly like a permissions failure, and the real
 * cause is invisible.
 *
 * @type {number[]} timestamps of recent requests
 */
const recentRequests = [];
const WINDOW_MS = 100_000;

/** Longest a single call will wait for quota before giving up and saying so. */
const MAX_WAIT_MS = 20_000;

async function awaitQuota() {
  const limit = config.gtm.rateLimit;
  if (!limit || limit <= 0) return; // limiter disabled
  let waited = 0;
  for (;;) {
    const now = Date.now();
    while (recentRequests.length && recentRequests[0] <= now - WINDOW_MS) recentRequests.shift();
    if (recentRequests.length < limit) {
      recentRequests.push(now);
      return;
    }
    const waitMs = recentRequests[0] + WINDOW_MS - now + 50;
    if (waited + waitMs > MAX_WAIT_MS) {
      throw new GoogleApiError(
        `Held back locally to stay inside the Tag Manager API quota (${limit} requests per 100 seconds, which is Google's per-project limit). ${recentRequests.length} requests are already in the current window. Wait about ${Math.ceil(waitMs / 1000)}s and try again, or narrow the request so it needs fewer calls.`,
        429,
        { quota: 'local' }
      );
    }
    log('info', 'pacing for the Tag Manager quota', { waitMs, inWindow: recentRequests.length, limit });
    await sleep(waitMs);
    waited += waitMs;
  }
}

/** Does a 403 body mean "out of quota" rather than "not allowed"? */
export function isQuotaError(status, json) {
  if (status !== 403 && status !== 429) return false;
  const err = json?.error || {};
  const reasons = (err.errors || []).map((e) => e.reason || '').join(' ');
  const haystack = `${err.message || ''} ${err.status || ''} ${reasons}`.toLowerCase();
  return /quota|rate ?limit|ratelimitexceeded|userratelimitexceeded|resource_exhausted/.test(haystack);
}

// ---------------------------------------------------------------------------
// Authenticated requests
// ---------------------------------------------------------------------------

export class GoogleApiError extends Error {
  constructor(message, status, detail) {
    super(message);
    this.name = 'GoogleApiError';
    this.status = status;
    this.detail = detail;
  }
}

/**
 * One authenticated call against a Google API.
 * @param {string} refreshToken
 * @param {string} url
 * @param {{method?: string, body?: any, headers?: Record<string,string>}} [opts]
 */
export async function googleApi(refreshToken, url, opts = {}) {
  const token = await getGoogleAccessToken(refreshToken);
  const init = {
    method: opts.method || 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...opts.headers },
  };
  if (opts.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }

  const send = async () => {
    await awaitQuota();
    let r = await fetchWithTimeout(url, init);

    // A 401 here means the cached access token died early; drop it and retry once.
    if (r.status === 401) {
      accessCache.delete(refreshToken);
      const fresh = await getGoogleAccessToken(refreshToken);
      init.headers.Authorization = `Bearer ${fresh}`;
      r = await fetchWithTimeout(url, init);
    }

    const text = await r.text();
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text.slice(0, 500) };
    }
    return { r, json };
  };

  let { r, json } = await send();

  // Google reports an exhausted Tag Manager quota as 403, which is otherwise
  // indistinguishable from a permissions failure. One backed-off retry turns
  // most of these into a success; if it does not, the error below says quota
  // rather than permissions.
  if (!r.ok && isQuotaError(r.status, json)) {
    const backoffMs = Number(config.gtm.quotaBackoffMs) || 5_000;
    log('warn', 'tag manager quota hit, backing off once', { backoffMs, status: r.status });
    await sleep(backoffMs);
    ({ r, json } = await send());
  }

  if (!r.ok) {
    const apiErr = json.error || {};
    const quota = isQuotaError(r.status, apiErr && Object.keys(apiErr).length ? { error: apiErr } : json);
    const message = apiErr.message || `Google API returned HTTP ${r.status}`;
    log('warn', 'google api error', { url: url.split('?')[0], status: r.status, message, quota });
    const err = new GoogleApiError(message, r.status, apiErr);
    err.isQuota = quota;
    throw err;
  }
  return json;
}

export const _internal = { accessCache, decodeIdToken, recentRequests, awaitQuota };
