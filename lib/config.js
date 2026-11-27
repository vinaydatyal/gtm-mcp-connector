/**
 * Configuration, loaded once at boot from the environment.
 *
 * Everything the server needs is here, validated up front so that a
 * misconfigured deployment fails on start rather than halfway through an
 * OAuth flow.
 */

import { createHash } from 'node:crypto';

/** @param {string} name @param {string} [fallback] */
function env(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  return v;
}

/** @param {string|undefined} v */
function bool(v, fallback = false) {
  if (v === undefined || v === '') return fallback;
  return /^(1|true|yes|on)$/i.test(v);
}

/** Strip any trailing slash so URL concatenation is predictable. */
function trimSlash(u) {
  return u.replace(/\/+$/, '');
}

const errors = [];

// ---------------------------------------------------------------------------
// Core identity
// ---------------------------------------------------------------------------

// The public origin this server is reachable at, e.g. https://gtm.example.com
// This is the OAuth issuer, so it must be exactly what Claude sees.
let baseUrl = env('BASE_URL');
if (!baseUrl) {
  errors.push('BASE_URL is required (the public https:// origin of this server, e.g. https://gtm.example.com)');
  baseUrl = 'http://localhost:8080';
}
baseUrl = trimSlash(baseUrl);

const isLocal = /^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(baseUrl);
if (!baseUrl.startsWith('https://') && !isLocal) {
  errors.push(`BASE_URL must use https:// (got ${baseUrl})`);
}

// The MCP endpoint path. The protected-resource metadata "resource" value must
// match the URL the user types into Claude exactly, so keep these in sync.
const mcpPath = env('MCP_PATH', '/mcp');
const resourceUrl = baseUrl + mcpPath;

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

const secret = env('SERVER_SECRET');
if (!secret) {
  errors.push('SERVER_SECRET is required (generate with: npm run secret)');
} else if (secret.length < 32) {
  errors.push('SERVER_SECRET must be at least 32 characters');
}

const googleClientId = env('GOOGLE_CLIENT_ID');
const googleClientSecret = env('GOOGLE_CLIENT_SECRET');
if (!googleClientId) errors.push('GOOGLE_CLIENT_ID is required');
if (!googleClientSecret) errors.push('GOOGLE_CLIENT_SECRET is required');

// ---------------------------------------------------------------------------
// Who is allowed in
// ---------------------------------------------------------------------------

// This server is on the public internet and accepts dynamic client
// registration from anyone. The email allowlist is the thing that actually
// stops a stranger from connecting it to their own Claude account.
const allowedEmails = (env('ALLOWED_EMAILS', '') || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
if (allowedEmails.length === 0) {
  errors.push('ALLOWED_EMAILS is required (comma-separated Google account emails permitted to connect)');
}

// ---------------------------------------------------------------------------
// Scopes and capabilities
// ---------------------------------------------------------------------------

// Tag Manager edits land in a workspace, not on the live site. Publishing a
// workspace is what changes what visitors load, and this server never asks
// for the scope that allows it: tagmanager.publish is deliberately absent, so
// even a confused model cannot push a change live. Review and publish in the
// Tag Manager UI.
const enableWrite = bool(env('GTM_ENABLE_WRITE'), false);

// Creating a container version is a snapshot of a workspace, not a
// publication, but it is still a change to the container's history, so it has
// its own flag. Useful as a restore point before editing.
const enableVersions = bool(env('GTM_ENABLE_VERSIONS'), false);

if (enableVersions && !enableWrite) {
  errors.push('GTM_ENABLE_VERSIONS requires GTM_ENABLE_WRITE to also be true');
}

// Deleting tags, triggers and variables. Separate from editing because a
// delete cannot be undone from a workspace — only by discarding the whole
// workspace or republishing an older version.
const enableDelete = bool(env('GTM_ENABLE_DELETE'), false);

if (enableDelete && !enableWrite) {
  errors.push('GTM_ENABLE_DELETE requires GTM_ENABLE_WRITE to also be true');
}

const googleScopes = [
  'openid',
  'email',
  // Read access to accounts, containers, workspaces and everything in them.
  'https://www.googleapis.com/auth/tagmanager.readonly',
  // Create and edit tags, triggers, variables and workspaces. Does not allow
  // publishing.
  ...(enableWrite ? ['https://www.googleapis.com/auth/tagmanager.edit.containers'] : []),
  // Create container versions (snapshots). Does not allow publishing.
  ...(enableVersions ? ['https://www.googleapis.com/auth/tagmanager.edit.containerversions'] : []),
  // Deliberately never requested:
  //   tagmanager.publish          — would allow pushing changes live
  //   tagmanager.delete.containers — would allow deleting whole containers
  //   tagmanager.manage.accounts   — would allow account-level changes
  //   tagmanager.manage.users      — would allow changing who has access
];

// Scopes we advertise to Claude. These are ours, not Google's.
const scopesSupported = [
  'gtm.read',
  ...(enableWrite ? ['gtm.write'] : []),
  ...(enableVersions ? ['gtm.versions'] : []),
  'offline_access',
];

// Client ID Metadata Documents are an alternative to DCR. Off by default:
// stateless DCR costs this server nothing, and DCR is the better-exercised
// path. Turn it on if you would rather Claude not register a client each time.
const enableCimd = bool(env('ENABLE_CIMD'), false);

// ---------------------------------------------------------------------------
// Redirect URI policy
// ---------------------------------------------------------------------------

// Anyone can register a client here, so registered redirect URIs alone are not
// a safe basis for redirecting a user. Every redirect target must also pass
// this policy, which is what prevents this server being used as an open
// redirect to launder an authorization code.
const extraRedirectUris = (env('EXTRA_REDIRECT_URIS', '') || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const hostedClaudeRedirects = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
];

/**
 * Claude Code is a native client and uses an RFC 8252 loopback redirect on an
 * ephemeral port, so the port must be ignored when matching.
 * @param {string} uri
 */
export function isAllowedRedirectUri(uri) {
  if (hostedClaudeRedirects.includes(uri)) return true;
  if (extraRedirectUris.includes(uri)) return true;
  let u;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')) {
    // Port deliberately ignored (RFC 8252 §7.3). Path must still match.
    return u.pathname === '/callback' || u.pathname === '/oauth/callback';
  }
  return false;
}

/** True for loopback targets, which get an extra confirmation screen. */
export function isLoopbackRedirectUri(uri) {
  try {
    const u = new URL(uri);
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Upstream endpoints (overridable so the test suite can point at a local stub)
// ---------------------------------------------------------------------------

const google = {
  authUrl: env('GOOGLE_AUTH_URL', 'https://accounts.google.com/o/oauth2/v2/auth'),
  tokenUrl: env('GOOGLE_TOKEN_URL', 'https://oauth2.googleapis.com/token'),
  clientId: googleClientId,
  clientSecret: googleClientSecret,
  scopes: googleScopes,
  redirectUri: baseUrl + '/oauth/google/callback',
};

const gtm = {
  apiBase: trimSlash(env('GTM_API_BASE', 'https://tagmanager.googleapis.com/tagmanager/v2')),
  // Optional: narrows discovery to one account when the signed-in Google
  // account can see several. A numeric account ID, e.g. 6012345678.
  accountId: env('GTM_ACCOUNT_ID', '') || null,
  // How long the account/container map is cached in memory. Containers are
  // created rarely, so a few minutes saves a lot of round trips when
  // resolving "GTM-ABC123" to an API path.
  discoveryTtl: Number(env('GTM_DISCOVERY_TTL', '600')),
  // Google allows 0.25 queries per second per project, measured over a
  // sliding 100-second window: 25 requests per 100 seconds. The client paces
  // itself to stay inside that, because an exceeded quota comes back as a 403
  // that looks just like a permissions failure. Set to 0 to disable pacing
  // (useful only against a stub). Raise it if you have been granted more
  // quota in the API Console.
  // Ceiling on how many accounts one call may enumerate while building the
  // container index. This is a safety valve, not the usual brake: the quota
  // limiter above paces the walk and stops it when the window is spent, and
  // partial progress is kept so the next call resumes. Lower it only to stop
  // one cold resolve monopolising the window on a very large portfolio.
  discoveryBudget: Number(env('GTM_DISCOVERY_BUDGET', '100')),
  rateLimit: Number(env('GTM_MAX_REQUESTS_PER_100S', '25')),
  // How long to wait before the single retry after Google reports a quota
  // error.
  quotaBackoffMs: Number(env('GTM_QUOTA_BACKOFF_MS', '5000')),
};

// ---------------------------------------------------------------------------
// Lifetimes
// ---------------------------------------------------------------------------

const ttl = {
  authRequest: 10 * 60, // the Google round trip
  authCode: 60, // our code, exchanged immediately
  accessToken: Number(env('ACCESS_TOKEN_TTL', '3600')),
  refreshToken: Number(env('REFRESH_TOKEN_TTL', String(30 * 24 * 3600))),
};

export const config = {
  baseUrl,
  mcpPath,
  resourceUrl,
  issuer: baseUrl,
  port: Number(env('PORT', '8080')),
  host: env('HOST', '0.0.0.0'),
  secret: secret || 'invalid',
  allowedEmails,
  enableWrite,
  enableVersions,
  enableDelete,
  enableCimd,
  scopesSupported,
  google,
  gtm,
  ttl,
  stateDir: env('STATE_DIR'),
  logLevel: env('LOG_LEVEL', 'info'),
  strictResource: bool(env('STRICT_RESOURCE'), false),
  serverName: env('SERVER_NAME', 'gtm-mcp'),
  version: '1.0.0',
  /** Short non-secret fingerprint, handy in logs. */
  secretFingerprint: secret ? createHash('sha256').update(secret).digest('hex').slice(0, 8) : 'none',
  configErrors: errors,
};

/** Print config problems and exit. Called from server.js. */
export function assertConfigValid() {
  if (errors.length === 0) return;
  console.error('\nConfiguration problems:\n');
  for (const e of errors) console.error('  - ' + e);
  console.error('\nSee .env.example and the README for what each value is.\n');
  process.exit(1);
}
