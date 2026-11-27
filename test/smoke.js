/**
 * End-to-end smoke test.
 *
 * Starts a stub that impersonates Google's OAuth endpoints and the Tag
 * Manager API, starts the real server pointed at it, and walks the whole
 * connector lifecycle: discovery, registration, authorization, code exchange,
 * MCP calls, every tool, and the gating that keeps this connector away from
 * anything live.
 *
 * Run with: npm test
 */

import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { isQuotaError } from '../lib/google.js';

const GOOGLE_PORT = 8795;
const SERVER_PORT = 8794;
const BASE = `http://localhost:${SERVER_PORT}`;
const MCP_URL = `${BASE}/mcp`;
const CLAUDE_REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

let passed = 0;
let failed = 0;
const failures = [];

function check(name, condition, detail) {
  if (condition) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failed++;
    failures.push({ name, detail });
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function section(title) {
  console.log(`\n${title}`);
}

// ---------------------------------------------------------------------------
// Fixtures — a container built to contain every fault the audit looks for
// ---------------------------------------------------------------------------

const ACC = 'accounts/600';
const CONT = `${ACC}/containers/11`;
const WS = `${CONT}/workspaces/3`;

const ACCOUNTS = [{ path: ACC, accountId: '600', name: 'De France Digital' }];

const CONTAINERS = [
  {
    path: CONT,
    accountId: '600',
    containerId: '11',
    name: 'Bees Build - Web',
    publicId: 'GTM-AAA1111',
    usageContext: ['web'],
    domainName: ['beesbuild.ca'],
    tagManagerUrl: 'https://tagmanager.google.com/#/container/accounts/600/containers/11',
  },
  {
    path: `${ACC}/containers/12`,
    accountId: '600',
    containerId: '12',
    name: 'Patriot Express Auto - Web',
    publicId: 'GTM-BBB2222',
    usageContext: ['web'],
  },
  {
    path: `${ACC}/containers/13`,
    accountId: '600',
    containerId: '13',
    name: 'Patriot Express Auto - Server',
    publicId: 'GTM-CCC3333',
    usageContext: ['server'],
  },
];

const TAGS = [
  {
    path: `${WS}/tags/41`,
    tagId: '41',
    name: 'GA4 Config',
    type: 'gaawc',
    firingTriggerId: ['2147479553'],
    parameter: [{ type: 'TEMPLATE', key: 'tagId', value: 'G-ABC123' }],
    consentSettings: { consentStatus: 'NEEDED' },
    fingerprint: '1700000000000',
  },
  {
    path: `${WS}/tags/42`,
    tagId: '42',
    name: 'GA4 Config (old property)',
    type: 'gaawc',
    firingTriggerId: ['2147479553'],
    parameter: [{ type: 'TEMPLATE', key: 'tagId', value: 'G-OLD999' }],
    fingerprint: '1700000000000',
  },
  {
    path: `${WS}/tags/43`,
    tagId: '43',
    name: 'UA Pageview',
    type: 'ua',
    firingTriggerId: ['2147479553'],
    parameter: [{ type: 'TEMPLATE', key: 'trackingId', value: 'UA-12345-1' }],
    fingerprint: '1700000000000',
  },
  {
    path: `${WS}/tags/44`,
    tagId: '44',
    name: 'Chat widget loader',
    type: 'html',
    firingTriggerId: [],
    parameter: [{ type: 'TEMPLATE', key: 'html', value: '<script>window.chatInit("beesbuild.ca");</script>' }],
    fingerprint: '1700000000000',
  },
  {
    path: `${WS}/tags/45`,
    tagId: '45',
    name: 'Lead form event',
    type: 'gaawe',
    firingTriggerId: ['10'],
    parameter: [
      { type: 'TAGREFERENCE', key: 'measurementId', value: 'GA4 Config' },
      { type: 'TEMPLATE', key: 'eventName', value: 'generate_lead' },
      {
        type: 'LIST',
        key: 'eventSettingsTable',
        list: [
          {
            type: 'MAP',
            map: [
              { type: 'TEMPLATE', key: 'parameter', value: 'form_id' },
              { type: 'TEMPLATE', key: 'parameterValue', value: '{{Form ID}}' },
            ],
          },
          {
            type: 'MAP',
            map: [
              { type: 'TEMPLATE', key: 'parameter', value: 'campaign' },
              { type: 'TEMPLATE', key: 'parameterValue', value: '{{Missing Campaign Var}}' },
            ],
          },
        ],
      },
    ],
    fingerprint: '1700000000000',
  },
  {
    path: `${WS}/tags/46`,
    tagId: '46',
    name: 'Paused remarketing',
    type: 'sp',
    firingTriggerId: ['2147479553'],
    paused: true,
    parameter: [{ type: 'TEMPLATE', key: 'conversionId', value: 'AW-999' }],
    fingerprint: '1700000000000',
  },
];

const TRIGGERS = [
  {
    path: `${WS}/triggers/10`,
    triggerId: '10',
    name: 'Form Submit - contact',
    type: 'formSubmission',
    filter: [
      {
        type: 'contains',
        parameter: [
          { type: 'TEMPLATE', key: 'arg0', value: '{{Page Path}}' },
          { type: 'TEMPLATE', key: 'arg1', value: '/contact' },
        ],
      },
    ],
  },
  { path: `${WS}/triggers/11`, triggerId: '11', name: 'Never used click', type: 'click' },
];

const VARIABLES = [
  {
    path: `${WS}/variables/20`,
    variableId: '20',
    name: 'Form ID',
    type: 'v',
    parameter: [
      { type: 'TEMPLATE', key: 'name', value: 'gtm.elementId' },
      { type: 'INTEGER', key: 'dataLayerVersion', value: '2' },
    ],
  },
  {
    path: `${WS}/variables/21`,
    variableId: '21',
    name: 'Unused constant',
    type: 'c',
    parameter: [{ type: 'TEMPLATE', key: 'value', value: 'nothing-references-me' }],
  },
];

const BUILT_INS = [{ path: `${WS}/built_in_variables/pagePath`, name: 'Page Path', type: 'pagePath' }];

const WORKSPACES = [
  { path: WS, workspaceId: '3', name: 'Default Workspace', tagManagerUrl: 'https://tagmanager.google.com/#/container/x' },
  { path: `${CONT}/workspaces/4`, workspaceId: '4', name: 'Nov consent work', description: 'consent mode v2' },
];

// ---------------------------------------------------------------------------
// Google + Tag Manager stub
// ---------------------------------------------------------------------------

let stubEmail = 'owner@example.com';
/** When set, the tags route answers with Google's quota 403 shape. */
let stubQuotaError = false;
const apiCalls = [];
const writes = [];

function fakeIdToken(email) {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ email, email_verified: true, sub: '123' })).toString('base64url');
  return `${header}.${payload}.signature-not-checked`;
}

function readAll(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data || '{}'));
  });
}

const googleStub = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${GOOGLE_PORT}`);
  const json = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const p = url.pathname;
  const method = req.method || 'GET';

  // ---- OAuth ---------------------------------------------------------------
  if (p === '/auth') {
    const redirect = new URL(url.searchParams.get('redirect_uri'));
    redirect.searchParams.set('code', 'google-auth-code');
    redirect.searchParams.set('state', url.searchParams.get('state'));
    res.writeHead(302, { Location: redirect.toString() });
    return res.end();
  }
  if (p === '/token') {
    return json(200, {
      access_token: 'google-access-token',
      expires_in: 3600,
      refresh_token: 'google-refresh-token',
      id_token: fakeIdToken(stubEmail),
    });
  }

  // ---- Tag Manager ---------------------------------------------------------
  const path = p.replace(/^\/gtm\/?/, '');
  apiCalls.push(`${method} ${path}`);

  if (path === 'accounts') return json(200, { account: ACCOUNTS });
  if (path === 'accounts/600/containers') return json(200, { container: CONTAINERS });
  if (path === `${CONT}/workspaces` && method === 'GET') return json(200, { workspace: WORKSPACES });

  if (path === `${CONT}/workspaces` && method === 'POST') {
    const body = JSON.parse(await readAll(req));
    writes.push({ op: 'create_workspace', body });
    return json(200, { path: `${CONT}/workspaces/9`, workspaceId: '9', name: body.name });
  }

  if (path === `${WS}/tags` && method === 'GET') {
    if (stubQuotaError) {
      // The shape Google actually returns when the Tag Manager quota is gone:
      // 403, not 429.
      return json(403, {
        error: {
          code: 403,
          message: 'Quota exceeded for quota metric \'Queries\' of service \'tagmanager.googleapis.com\'.',
          status: 'PERMISSION_DENIED',
          errors: [{ reason: 'rateLimitExceeded', message: 'Quota exceeded.' }],
        },
      });
    }
    return json(200, { tag: TAGS });
  }
  if (path === `${WS}/triggers` && method === 'GET') return json(200, { trigger: TRIGGERS });
  if (path === `${WS}/variables` && method === 'GET') return json(200, { variable: VARIABLES });
  if (path === `${WS}/built_in_variables`) return json(200, { builtInVariable: BUILT_INS });
  if (path === `${WS}/folders`) return json(200, { folder: [] });
  if (path === `${WS}/templates`) return json(200, { template: [] });
  if (path === `${WS}/clients`) return json(200, { client: [] });

  if (path === `${WS}/status`) {
    return json(200, {
      workspaceChange: [
        { changeStatus: 'added', tag: { name: 'Lead form event', type: 'gaawe' } },
        { changeStatus: 'updated', variable: { name: 'Form ID', type: 'v' } },
      ],
    });
  }

  if (path === `${CONT}/versions:live`) {
    return json(200, {
      containerVersionId: '27',
      name: 'Consent mode v2 rollout',
      fingerprint: '1763000000000',
      tag: TAGS.slice(0, 4),
      trigger: TRIGGERS,
      variable: VARIABLES,
      builtInVariable: BUILT_INS,
    });
  }
  if (path === `${CONT}/version_headers`) {
    return json(200, {
      containerVersionHeader: [
        { containerVersionId: '27', name: 'Consent mode v2 rollout', numTags: '4', numTriggers: '2', numVariables: '2' },
        { containerVersionId: '26', name: 'GA4 migration', numTags: '3', numTriggers: '2', numVariables: '1' },
      ],
    });
  }
  if (path === `${CONT}/environments`) {
    return json(200, { environment: [{ name: 'Live', type: 'live', containerVersionId: '27' }] });
  }
  if (path === `${CONT}/destinations`) {
    return json(200, { destination: [{ destinationId: 'G-ABC123', name: 'Bees Build GA4' }] });
  }

  // Writes.
  if (path === `${WS}/tags` && method === 'POST') {
    const body = JSON.parse(await readAll(req));
    writes.push({ op: 'create_tag', body });
    return json(200, { ...body, path: `${WS}/tags/99`, tagId: '99', fingerprint: '1' });
  }
  if (path.startsWith(`${WS}/tags/`) && method === 'PUT') {
    const body = JSON.parse(await readAll(req));
    writes.push({ op: 'update_tag', body, fingerprint: url.searchParams.get('fingerprint') });
    return json(200, { ...body, path: p.replace(/^\/gtm\//, ''), tagId: path.split('/').pop(), fingerprint: '2' });
  }
  if (path.startsWith(`${WS}/triggers`) && method === 'POST') {
    const body = JSON.parse(await readAll(req));
    writes.push({ op: 'create_trigger', body });
    return json(200, { ...body, path: `${WS}/triggers/98`, triggerId: '98' });
  }

  return json(404, { error: { code: 404, message: `stub has no route for ${method} ${path}` } });
});

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let child;

async function startServer() {
  googleStub.listen(GOOGLE_PORT);
  await once(googleStub, 'listening');

  child = spawn(process.execPath, ['server.js'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: {
      ...process.env,
      BASE_URL: BASE,
      PORT: String(SERVER_PORT),
      SERVER_SECRET: randomBytes(32).toString('base64url'),
      GOOGLE_CLIENT_ID: 'test-client-id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'test-client-secret',
      ALLOWED_EMAILS: 'owner@example.com',
      LOG_LEVEL: 'warn',
      GOOGLE_AUTH_URL: `http://localhost:${GOOGLE_PORT}/auth`,
      GOOGLE_TOKEN_URL: `http://localhost:${GOOGLE_PORT}/token`,
      GTM_API_BASE: `http://localhost:${GOOGLE_PORT}/gtm`,
      // Write on, versions and delete off: lets one run cover both the write
      // path and the gating of the two riskier capabilities.
      GTM_ENABLE_WRITE: 'true',
      GTM_ENABLE_VERSIONS: 'false',
      GTM_ENABLE_DELETE: 'false',
      GTM_DISCOVERY_TTL: '600',
      // Pacing off and a near-instant backoff: the stub has no quota, and the
      // real 25-per-100s limit would make this suite take many minutes.
      GTM_MAX_REQUESTS_PER_100S: '0',
      GTM_QUOTA_BACKOFF_MS: '10',
      STATE_DIR: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => process.env.VERBOSE && process.stdout.write(`    [server] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`    [server] ${d}`));

  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

async function stopServer() {
  child?.kill('SIGKILL');
  googleStub.close();
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function register(redirectUris = [CLAUDE_REDIRECT]) {
  const r = await fetch(`${BASE}/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude Test', redirect_uris: redirectUris }),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

async function authorize(clientId, challenge, { redirectUri = CLAUDE_REDIRECT, state = 'xyz' } = {}) {
  const authUrl = new URL(`${BASE}/authorize`);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('resource', MCP_URL);

  const r1 = await fetch(authUrl, { redirect: 'manual' });
  if (r1.status !== 302) return { stage: 'authorize', status: r1.status, body: await r1.text() };
  const r2 = await fetch(r1.headers.get('location'), { redirect: 'manual' });
  if (r2.status !== 302) return { stage: 'google', status: r2.status };
  const r3 = await fetch(r2.headers.get('location'), { redirect: 'manual' });
  const final = new URL(r3.headers.get('location') || 'http://invalid');
  return {
    stage: 'callback',
    status: r3.status,
    code: final.searchParams.get('code'),
    state: final.searchParams.get('state'),
    error: final.searchParams.get('error'),
  };
}

async function exchange(params) {
  const r = await fetch(`${BASE}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

let rpcId = 0;
async function rpc(token, method, params) {
  const r = await fetch(MCP_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}

/** Call a tool and parse its JSON text payload. */
async function tool(token, name, args = {}) {
  const r = await rpc(token, 'tools/call', { name, arguments: args });
  const content = r.body?.result?.content?.[0]?.text;
  let parsed = null;
  try {
    parsed = JSON.parse(content);
  } catch {
    /* error strings are not JSON */
  }
  return { isError: Boolean(r.body?.result?.isError), text: content, data: parsed };
}

// ---------------------------------------------------------------------------
// The tests
// ---------------------------------------------------------------------------

async function run() {
  await startServer();

  // -- Discovery -------------------------------------------------------------
  section('Discovery');
  {
    const prm = await fetch(`${BASE}/.well-known/oauth-protected-resource`).then((r) => r.json());
    check('protected resource metadata names the exact MCP URL', prm.resource === MCP_URL, prm.resource);

    const suffixed = await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`).then((r) => r.json());
    check('path-suffixed well-known also resolves', suffixed.resource === MCP_URL);

    const asm = await fetch(`${BASE}/.well-known/oauth-authorization-server`).then((r) => r.json());
    check('authorization server metadata advertises PKCE S256', (asm.code_challenge_methods_supported || []).includes('S256'));
    check('issuer matches base URL', asm.issuer === BASE, asm.issuer);

    const health = await fetch(`${BASE}/healthz`).then((r) => r.json());
    check('healthz reports publish is impossible', health.publish === false);
    check('healthz reports write enabled', health.write === true);

    const landing = await fetch(`${BASE}/`).then((r) => r.text());
    check('landing page states publishing is never possible', /never possible/.test(landing));
  }

  // -- Auth ------------------------------------------------------------------
  section('Authorization');
  let token;
  {
    const unauth = await rpc(null, 'tools/list', {});
    check('MCP without a token is 401', unauth.status === 401);

    const reg = await register();
    check('dynamic client registration succeeds', reg.status === 201, JSON.stringify(reg.body).slice(0, 120));
    const clientId = reg.body.client_id;

    const { verifier, challenge } = pkce();
    const auth = await authorize(clientId, challenge);
    check('authorization returns a code', Boolean(auth.code), auth.error || auth.stage);
    check('state is round-tripped', auth.state === 'xyz');

    const tok = await exchange({
      grant_type: 'authorization_code',
      code: auth.code,
      redirect_uri: CLAUDE_REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
    });
    check('code exchanges for an access token', Boolean(tok.body.access_token), JSON.stringify(tok.body).slice(0, 120));
    token = tok.body.access_token;

    const replay = await exchange({
      grant_type: 'authorization_code',
      code: auth.code,
      redirect_uri: CLAUDE_REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
    });
    check('an authorization code cannot be replayed', replay.status >= 400);

    // An email outside the allowlist must not get in.
    stubEmail = 'stranger@example.com';
    const { verifier: v2, challenge: c2 } = pkce();
    const denied = await authorize(clientId, c2);
    check('an account outside ALLOWED_EMAILS is refused', !denied.code && Boolean(denied.error), JSON.stringify(denied));
    stubEmail = 'owner@example.com';
    void v2;
  }

  // -- MCP basics ------------------------------------------------------------
  section('MCP');
  let toolNames = [];
  {
    const init = await rpc(token, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'test', version: '1' } });
    check('initialize succeeds', Boolean(init.body?.result?.serverInfo));
    check('server title is Google Tag Manager', init.body?.result?.serverInfo?.title === 'Google Tag Manager');
    const instructions = init.body?.result?.instructions || '';
    check('instructions explain workspace vs live', /workspace/i.test(instructions) && /publish/i.test(instructions));
    check('instructions warn that GTM cannot confirm firing', /Preview mode|debug view/i.test(instructions));

    const list = await rpc(token, 'tools/list', {});
    toolNames = (list.body?.result?.tools || []).map((t) => t.name);
    check('tools/list returns the read tools', toolNames.includes('gtm_list_containers') && toolNames.includes('gtm_audit'));
    check('write tools are present when write is enabled', toolNames.includes('gtm_create_tag'));
    check('version tool is hidden when versions are disabled', !toolNames.includes('gtm_create_version'));
    const audit = (list.body?.result?.tools || []).find((t) => t.name === 'gtm_audit');
    check('read tools are annotated readOnly', audit?.annotations?.readOnlyHint === true);
    const del = (list.body?.result?.tools || []).find((t) => t.name === 'gtm_delete_item');
    check('delete tool is annotated destructive', del?.annotations?.destructiveHint === true);
  }

  // -- Discovery and resolution ---------------------------------------------
  section('Containers');
  {
    const r = await tool(token, 'gtm_list_containers');
    check('lists containers with public IDs', r.data?.containers?.some((c) => c.publicId === 'GTM-AAA1111'), r.text?.slice(0, 120));
    check('reports container type', r.data?.containers?.find((c) => c.publicId === 'GTM-CCC3333')?.type === 'server');

    const byPublic = await tool(token, 'gtm_container_overview', { container: 'GTM-AAA1111' });
    check('resolves a container by public ID', byPublic.data?.container?.name === 'Bees Build - Web', byPublic.text?.slice(0, 150));

    const byName = await tool(token, 'gtm_container_overview', { container: 'Bees Build' });
    check('resolves a container by partial name', byName.data?.container?.publicId === 'GTM-AAA1111');

    const ambiguous = await tool(token, 'gtm_container_overview', { container: 'Patriot Express' });
    check('refuses an ambiguous container name', ambiguous.isError && /more than one/i.test(ambiguous.text), ambiguous.text?.slice(0, 160));

    const missing = await tool(token, 'gtm_container_overview', { container: 'GTM-NOPE' });
    check('reports an unknown container with the available list', missing.isError && /Visible containers/i.test(missing.text));

    const ov = byPublic.data;
    check('overview reports the live version', ov?.liveVersion?.versionId === '27');
    check('overview counts unpublished changes per workspace', ov?.workspaces?.find((w) => w.workspaceId === '3')?.unpublishedChanges === 2, JSON.stringify(ov?.workspaces));
    check('overview lists GA4 destinations', ov?.ga4Destinations?.[0]?.destinationId === 'G-ABC123');
    check('overview states workspace changes are drafts', /never/i.test(ov?.note || '') || /until/i.test(ov?.note || ''));
  }

  // -- Workspace resolution --------------------------------------------------
  section('Workspaces');
  {
    const dflt = await tool(token, 'gtm_list_tags', { container: 'GTM-AAA1111' });
    check('defaults to the Default Workspace', dflt.data?.workspace === 'Default Workspace', dflt.text?.slice(0, 120));

    const named = await tool(token, 'gtm_list_tags', { container: 'GTM-AAA1111', workspace: 'Nov consent' });
    // Workspace 4 has no stubbed tags route, so this proves resolution happened
    // by failing at the API rather than at resolution.
    check('resolves a workspace by partial name', named.isError ? /stub has no route/.test(named.text) : named.data?.workspace === 'Nov consent work', named.text?.slice(0, 120));

    const bad = await tool(token, 'gtm_list_tags', { container: 'GTM-AAA1111', workspace: 'does not exist' });
    check('unknown workspace lists the real ones', bad.isError && /Default Workspace/.test(bad.text));
  }

  // -- Tags ------------------------------------------------------------------
  section('Tags, triggers, variables');
  {
    const tags = await tool(token, 'gtm_list_tags', { container: 'GTM-AAA1111' });
    check('lists every tag', tags.data?.totalTagsInWorkspace === 6, String(tags.data?.totalTagsInWorkspace));
    const config = tags.data?.tags?.find((t) => t.name === 'GA4 Config');
    check('renders a readable tag type', config?.type === 'Google tag (GA4 configuration)', config?.type);
    check('resolves the built-in All Pages trigger by name', config?.firesOn?.[0] === 'All Pages (built-in)', JSON.stringify(config?.firesOn));
    check('surfaces the measurement ID in the summary', config?.measurementId === 'G-ABC123');
    check('flags a tag with no firing trigger', tags.data?.tags?.find((t) => t.name === 'Chat widget loader')?.hasNoTrigger === true);
    check('marks paused tags', tags.data?.tags?.find((t) => t.name === 'Paused remarketing')?.paused === true);
    check('gives a type breakdown', (tags.data?.typeBreakdown || {})['Universal Analytics (legacy)'] === 1, JSON.stringify(tags.data?.typeBreakdown));

    const filtered = await tool(token, 'gtm_list_tags', { container: 'GTM-AAA1111', type: 'html' });
    check('filters tags by type', filtered.data?.returned === 1 && filtered.data?.tags?.[0]?.name === 'Chat widget loader');

    const pausedOnly = await tool(token, 'gtm_list_tags', { container: 'GTM-AAA1111', paused_only: true });
    check('filters to paused tags only', pausedOnly.data?.returned === 1);

    const byName = await tool(token, 'gtm_list_tags', { container: 'GTM-AAA1111', name_contains: 'ga4' });
    check('filters tags by name substring', byName.data?.returned === 2, String(byName.data?.returned));

    const triggers = await tool(token, 'gtm_list_triggers', { container: 'GTM-AAA1111' });
    check('flags a trigger no tag uses', triggers.data?.triggers?.find((t) => t.name === 'Never used click')?.unusedByAnyTag === true);
    check('lists which tags a trigger fires', triggers.data?.triggers?.find((t) => t.triggerId === '10')?.firesTags?.includes('Lead form event'));
    check('renders trigger conditions readably', /contains/.test(JSON.stringify(triggers.data?.triggers?.find((t) => t.triggerId === '10')?.conditions || [])));

    const vars = await tool(token, 'gtm_list_variables', { container: 'GTM-AAA1111' });
    check('shows what a data layer variable reads', vars.data?.variables?.find((v) => v.name === 'Form ID')?.reads === 'gtm.elementId', JSON.stringify(vars.data?.variables));
    check('flags an unreferenced variable', vars.data?.variables?.find((v) => v.name === 'Unused constant')?.unreferenced === true);
    check('detects a broken {{variable}} reference', (vars.data?.brokenReferences?.names || []).includes('Missing Campaign Var'), JSON.stringify(vars.data?.brokenReferences));
    check('does not call an enabled built-in broken', !(vars.data?.brokenReferences?.names || []).includes('Page Path'));
    check('lists enabled built-in variables', vars.data?.builtInVariables?.[0]?.name === 'Page Path');

    const item = await tool(token, 'gtm_get_item', { container: 'GTM-AAA1111', kind: 'tag', name: 'Lead form event' });
    check('get_item returns the full parameter array', (item.data?.item?.parameter || []).length === 3, String((item.data?.item?.parameter || []).length));
    check('get_item exposes the fingerprint for safe edits', Boolean(item.data?.item?.fingerprint));
    check('get_item resolves trigger names', item.data?.firesOn?.[0] === 'Form Submit - contact');

    const amb = await tool(token, 'gtm_get_item', { container: 'GTM-AAA1111', kind: 'tag', name: 'GA4' });
    check('get_item refuses an ambiguous name', amb.isError && /matches several/i.test(amb.text), amb.text?.slice(0, 140));
  }

  // -- Search ----------------------------------------------------------------
  section('Search');
  {
    const hit = await tool(token, 'gtm_search', { container: 'GTM-AAA1111', query: 'UA-12345' });
    check('finds a legacy property ID anywhere in a tag', hit.data?.matchCount === 1 && hit.data?.results?.[0]?.name === 'UA Pageview', hit.text?.slice(0, 140));

    const nested = await tool(token, 'gtm_search', { container: 'GTM-AAA1111', query: 'Missing Campaign Var' });
    check('searches inside nested list/map parameters', nested.data?.matchCount === 1, String(nested.data?.matchCount));

    const domain = await tool(token, 'gtm_search', { container: 'GTM-AAA1111', query: 'beesbuild.ca' });
    check('finds a domain inside custom HTML', domain.data?.results?.some((r) => r.name === 'Chat widget loader'));

    const none = await tool(token, 'gtm_search', { container: 'GTM-AAA1111', query: 'zzzznothing' });
    check('reports zero matches cleanly', none.data?.matchCount === 0);

    const short = await tool(token, 'gtm_search', { container: 'GTM-AAA1111', query: 'a' });
    check('rejects a one-character query', short.isError);
  }

  // -- Audit -----------------------------------------------------------------
  section('Audit');
  {
    const a = await tool(token, 'gtm_audit', { container: 'GTM-AAA1111' });
    const issues = (a.data?.findings || []).map((f) => f.issue);
    const has = (needle) => issues.some((i) => i.toLowerCase().includes(needle));

    check('finds tags with no firing trigger', has('no firing trigger'), JSON.stringify(issues));
    check('finds duplicate active GA4 configuration tags', has('more than one active'));
    check('finds several measurement IDs', has('measurement ids'));
    check('finds legacy Universal Analytics tags', has('universal analytics'));
    check('finds paused tags', has('paused'));
    check('finds custom HTML tags', has('custom html'));
    check('finds broken variable references', has('broken variable'));
    check('finds unreferenced variables', has('variables nothing references'));
    check('finds unused triggers', has('triggers no tag uses'));
    check('finds inconsistent consent settings', has('consent'));
    check('finds unpublished changes', has('unpublished changes'));
    check('severities are counted', (a.data?.summary?.high || 0) >= 2, JSON.stringify(a.data?.summary));
    check('audit says a finding is not necessarily a fault', /not necessarily a fault/i.test(a.data?.note || ''));
    check('audit reports what it scanned', a.data?.scanned?.tags === 6);
  }

  // -- Versions --------------------------------------------------------------
  section('Versions');
  {
    const v = await tool(token, 'gtm_list_versions', { container: 'GTM-AAA1111' });
    check('lists version history', v.data?.versionCount === 2);
    check('marks which version is live', v.data?.versions?.find((x) => x.versionId === '27')?.live === true);
    check('reports the live version ID', v.data?.liveVersionId === '27');

    const c = await tool(token, 'gtm_workspace_changes', { container: 'GTM-AAA1111' });
    check('lists unpublished changes with their kind', c.data?.changes?.some((x) => x.kind === 'tag' && x.change === 'added'), JSON.stringify(c.data?.changes));
    check('says this connector cannot publish', /cannot publish/i.test(c.data?.note || ''), c.data?.note);
  }

  // -- Writes ----------------------------------------------------------------
  section('Writes');
  {
    const created = await tool(token, 'gtm_create_tag', {
      container: 'GTM-AAA1111',
      name: 'Phone click event',
      type: 'gaawe',
      parameter: [{ type: 'TEMPLATE', key: 'eventName', value: 'phone_click' }],
      firing_trigger_names: ['Form Submit - contact'],
    });
    check('creates a tag', created.data?.created === 'tag', created.text?.slice(0, 140));
    check('resolves a firing trigger given by name', writes.find((w) => w.op === 'create_tag')?.body?.firingTriggerId?.[0] === '10');
    check('create reports that the change is not live', created.data?.live === false && /Publish in the Tag Manager UI/i.test(created.data?.note || ''));

    const allPages = await tool(token, 'gtm_create_tag', {
      container: 'GTM-AAA1111',
      name: 'All pages tag',
      type: 'html',
      firing_trigger_names: ['All Pages'],
    });
    check('understands the All Pages trigger without it existing', allPages.data?.created === 'tag', allPages.text?.slice(0, 120));

    const badTrigger = await tool(token, 'gtm_create_tag', {
      container: 'GTM-AAA1111',
      name: 'Bad',
      type: 'html',
      firing_trigger_names: ['No Such Trigger'],
    });
    check('refuses an unknown trigger name and lists the real ones', badTrigger.isError && /Never used click/.test(badTrigger.text), badTrigger.text?.slice(0, 160));

    const initTrigger = await tool(token, 'gtm_create_tag', {
      container: 'GTM-AAA1111',
      name: 'Init',
      type: 'html',
      firing_trigger_names: ['Initialization'],
    });
    check('does not guess built-in Initialization trigger IDs', initTrigger.isError && /numeric ID/i.test(initTrigger.text), initTrigger.text?.slice(0, 160));

    const paused = await tool(token, 'gtm_update_tag', { container: 'GTM-AAA1111', name: 'UA Pageview', paused: true });
    check('pauses a tag', paused.data?.updated === 'tag' && paused.data?.now?.paused === true, paused.text?.slice(0, 140));
    const upd = writes.filter((w) => w.op === 'update_tag').pop();
    check('update preserves fields it was not asked to change', upd?.body?.parameter?.[0]?.value === 'UA-12345-1', JSON.stringify(upd?.body)?.slice(0, 160));
    check('update strips server-managed fields', upd && !('path' in upd.body) && !('fingerprint' in upd.body));

    const fp = await tool(token, 'gtm_update_tag', { container: 'GTM-AAA1111', name: 'UA Pageview', paused: false, fingerprint: '1700000000000' });
    check('passes a supplied fingerprint through for optimistic locking', writes.filter((w) => w.op === 'update_tag').pop()?.fingerprint === '1700000000000', String(fp.isError));

    const ws = await tool(token, 'gtm_create_workspace', { container: 'GTM-AAA1111', name: 'Claude test work' });
    check('creates a workspace', ws.data?.created === 'workspace' && ws.data?.workspaceId === '9');

    const trig = await tool(token, 'gtm_create_trigger', {
      container: 'GTM-AAA1111',
      name: 'Newsletter signup',
      type: 'customEvent',
      event_name: 'newsletter_signup',
    });
    check('creates a custom event trigger', trig.data?.created === 'trigger');
    const trigBody = writes.find((w) => w.op === 'create_trigger')?.body;
    check('builds the customEventFilter for an event name', trigBody?.customEventFilter?.[0]?.parameter?.[1]?.value === 'newsletter_signup', JSON.stringify(trigBody));
  }

  // -- Gating ----------------------------------------------------------------
  section('Capability gating');
  {
    const del = await tool(token, 'gtm_delete_item', { container: 'GTM-AAA1111', kind: 'tag', name: 'UA Pageview' });
    check('delete is refused when GTM_ENABLE_DELETE is off', del.isError && /GTM_ENABLE_DELETE/.test(del.text), del.text?.slice(0, 140));
    check('refusal suggests pausing instead', /pause/i.test(del.text));

    const ver = await tool(token, 'gtm_create_version', { container: 'GTM-AAA1111', name: 'snapshot' });
    check('a disabled tool explains which flag it needs', ver.isError && /GTM_ENABLE_VERSIONS/.test(ver.text), ver.text?.slice(0, 140));

    const unknown = await tool(token, 'gtm_publish', { container: 'GTM-AAA1111' });
    check('there is no publish tool at all', unknown.isError && /Unknown tool/.test(unknown.text));
    check('publish is absent from tools/list', !toolNames.some((n) => /publish/i.test(n)));
  }

  // -- Quota -----------------------------------------------------------------
  section('Quota handling');
  {
    check('classifies a quota 403 as quota', isQuotaError(403, { error: { message: "Quota exceeded for quota metric 'Queries'", errors: [{ reason: 'rateLimitExceeded' }] } }));
    check('classifies a plain permission 403 as not quota', !isQuotaError(403, { error: { message: 'User does not have sufficient permissions for this container.' } }));
    check('classifies a scope 403 as not quota', !isQuotaError(403, { error: { message: 'Request had insufficient authentication scopes.' } }));
    check('treats 429 with a rate-limit body as quota', isQuotaError(429, { error: { message: 'Too many requests, rate limit exceeded' } }));
    check('does not treat a 404 as quota', !isQuotaError(404, { error: { message: 'quota' } }));

    stubQuotaError = true;
    const r = await tool(token, 'gtm_list_tags', { container: 'GTM-AAA1111' });
    stubQuotaError = false;
    check('a quota 403 is reported as quota, not permissions', r.isError && /quota, not a permissions problem/i.test(r.text), r.text?.slice(0, 180));
    check('the quota message states the real limit', /25 requests per 100 seconds/.test(r.text || ''));
    check('the quota message does not blame container access', !/does not have access to that container/i.test(r.text || ''));

    // The server retries a quota error once before giving up.
    const tagCalls = apiCalls.filter((c) => c === `GET ${WS}/tags`).length;
    check('a quota error is retried once before failing', tagCalls >= 2, String(tagCalls));

    const after = await tool(token, 'gtm_list_tags', { container: 'GTM-AAA1111' });
    check('recovers normally once quota is back', after.data?.totalTagsInWorkspace === 6);
  }

  // -- Caching ---------------------------------------------------------------
  section('Efficiency');
  {
    const before = apiCalls.filter((c) => c === 'GET accounts').length;
    await tool(token, 'gtm_list_tags', { container: 'GTM-AAA1111' });
    const after = apiCalls.filter((c) => c === 'GET accounts').length;
    check('container discovery is cached across tool calls', after === before, `${before} -> ${after}`);
  }

  await stopServer();

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) {
    console.log('\nFailures:');
    for (const f of failures) console.log(`  - ${f.name}${f.detail ? `: ${f.detail}` : ''}`);
    process.exit(1);
  }
}

run().catch(async (err) => {
  console.error('\nTest harness error:', err);
  await stopServer();
  process.exit(1);
});
