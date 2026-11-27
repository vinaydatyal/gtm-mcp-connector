/**
 * Google Tag Manager API v2.
 *
 * Two things make this API awkward to hand to a model directly, and both are
 * solved here rather than in the tool layer:
 *
 *   1. Everything is addressed by a path built from numeric IDs
 *      (accounts/6012345678/containers/987654/workspaces/3/tags/41). Nobody
 *      knows those numbers. People say "GTM-ABC1234" or "the Bees Build
 *      container", so resolveContainer() turns any of those into a path, and
 *      caches the account/container map so it costs one round trip an hour
 *      rather than one per call.
 *
 *   2. Tag and variable objects are mostly a flat "parameter" array of
 *      key/value/list/map structs. A container with 60 tags is hundreds of
 *      kilobytes of that, far more than a tool response should carry, and
 *      almost none of it is what was asked. The summarise* functions here
 *      return the shape of a thing; the detail tools return the whole object
 *      for one named item.
 */

import { config } from './config.js';
import { GoogleApiError, googleApi } from './google.js';
import { log, nowSec } from './util.js';

/** @param {string} path e.g. "accounts" or "accounts/1/containers/2/workspaces/3/tags" */
function url(path, query) {
  const u = `${config.gtm.apiBase}/${path.replace(/^\/+/, '')}`;
  if (!query) return u;
  const qs = new URLSearchParams(query).toString();
  return qs ? `${u}?${qs}` : u;
}

/**
 * One GTM API call.
 * @param {string} refreshToken
 * @param {string} path
 * @param {{method?: string, body?: any, query?: Record<string,string>}} [opts]
 */
export function gtmApi(refreshToken, path, opts = {}) {
  return googleApi(refreshToken, url(path, opts.query), { method: opts.method, body: opts.body });
}

/**
 * Follow nextPageToken until the collection is exhausted.
 *
 * Capped, because an unbounded loop against someone else's API is a way to
 * get rate limited by surprise. A container with more than 1000 tags is not a
 * container anyone should be auditing one page at a time anyway.
 *
 * @param {string} refreshToken
 * @param {string} path
 * @param {string} collectionKey the singular key GTM uses, e.g. "tag"
 * @param {Record<string,string>} [query]
 */
async function pageAll(refreshToken, path, collectionKey, query = {}) {
  const out = [];
  let pageToken;
  for (let page = 0; page < 10; page++) {
    const q = { ...query };
    if (pageToken) q.pageToken = pageToken;
    const json = await gtmApi(refreshToken, path, { query: Object.keys(q).length ? q : undefined });
    const items = json[collectionKey];
    if (Array.isArray(items)) out.push(...items);
    pageToken = json.nextPageToken;
    if (!pageToken) return out;
  }
  log('warn', 'gtm: pagination cap reached', { path, got: out.length });
  return out;
}

// ---------------------------------------------------------------------------
// Accounts, containers, and the discovery cache
// ---------------------------------------------------------------------------

/**
 * Accounts and containers change rarely, and resolving a friendly container
 * name means listing every container the account can see. Cached per Google
 * identity so that "GTM-ABC1234" costs nothing to look up after the first
 * time.
 * @type {Map<string, {exp: number, accounts: any[], containers: any[]}>}
 */
const discoveryCache = new Map();

export function clearDiscoveryCache(refreshToken) {
  if (refreshToken) discoveryCache.delete(refreshToken);
  else discoveryCache.clear();
}

export function listAccounts(refreshToken) {
  return pageAll(refreshToken, 'accounts', 'account');
}

/** @param {string} accountPath e.g. "accounts/6012345678" */
export function listContainers(refreshToken, accountPath) {
  return pageAll(refreshToken, `${accountPath}/containers`, 'container');
}

/**
 * Every container the signed-in account can see, with its account attached.
 * @param {string} refreshToken
 * @param {boolean} [force] bypass the cache
 */
export async function discover(refreshToken, force = false) {
  const hit = discoveryCache.get(refreshToken);
  if (!force && hit && hit.exp > nowSec()) return hit;

  let accounts = await listAccounts(refreshToken);
  if (config.gtm.accountId) {
    accounts = accounts.filter((a) => String(a.accountId) === String(config.gtm.accountId));
  }

  const containers = [];
  for (const account of accounts) {
    try {
      const list = await listContainers(refreshToken, account.path);
      for (const c of list) containers.push({ ...c, accountName: account.name });
    } catch (err) {
      // One account the user can see but not read containers in should not
      // sink discovery for the others.
      log('warn', 'gtm: container list failed', { account: account.path, error: err?.message });
    }
  }

  const entry = { exp: nowSec() + config.gtm.discoveryTtl, accounts, containers };
  discoveryCache.set(refreshToken, entry);
  if (discoveryCache.size > 200) {
    for (const [k, v] of discoveryCache) if (v.exp < nowSec()) discoveryCache.delete(k);
  }
  log('info', 'gtm: discovered', { accounts: accounts.length, containers: containers.length });
  return entry;
}

const normalise = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');

/**
 * Accept whatever the user said and turn it into a real container.
 *
 * Takes a public ID ("GTM-ABC1234"), a container name ("Bees Build - Web"), a
 * numeric container ID, or a full API path. Ambiguity is an error with the
 * candidates listed, never a silent guess: editing the wrong client's
 * container is not a recoverable mistake.
 *
 * @param {string} refreshToken
 * @param {string} input
 */
export async function resolveContainer(refreshToken, input) {
  const raw = String(input || '').trim();
  if (!raw) throw new GoogleApiError('A container is required (public ID like GTM-ABC1234, or its name).', 400, {});

  // Already a path.
  const pathMatch = raw.match(/^accounts\/(\d+)\/containers\/(\d+)/);
  const { containers } = await discover(refreshToken);

  if (pathMatch) {
    const found = containers.find((c) => c.path === `accounts/${pathMatch[1]}/containers/${pathMatch[2]}`);
    if (found) return found;
    throw new GoogleApiError(`No container at path "${raw}" is visible to this Google account.`, 404, {});
  }

  const want = normalise(raw);

  // Public ID is the strongest signal and is unique.
  const byPublic = containers.filter((c) => normalise(c.publicId) === want);
  if (byPublic.length === 1) return byPublic[0];

  // Numeric container ID.
  if (/^\d+$/.test(raw)) {
    const byId = containers.filter((c) => String(c.containerId) === raw);
    if (byId.length === 1) return byId[0];
  }

  const exact = containers.filter((c) => normalise(c.name) === want);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw ambiguous(raw, exact);

  const partial = containers.filter((c) => normalise(c.name).includes(want) || want.includes(normalise(c.name)));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) throw ambiguous(raw, partial);

  throw new GoogleApiError(
    `No Tag Manager container matches "${raw}". Visible containers: ${
      containers.map((c) => `${c.name} (${c.publicId})`).join(', ') || '(none)'
    }`,
    404,
    { available: containers.map((c) => c.publicId) }
  );
}

function ambiguous(input, matches) {
  return new GoogleApiError(
    `"${input}" matches more than one container: ${matches
      .map((c) => `${c.name} (${c.publicId})`)
      .join(', ')}. Use the public ID.`,
    400,
    { matches: matches.map((c) => c.publicId) }
  );
}

// ---------------------------------------------------------------------------
// Workspaces
// ---------------------------------------------------------------------------

export function listWorkspaces(refreshToken, containerPath) {
  return pageAll(refreshToken, `${containerPath}/workspaces`, 'workspace');
}

/**
 * Resolve a workspace within a container.
 *
 * With no input, prefers the Default Workspace, then the only workspace if
 * there is one. A container with several named workspaces and no stated
 * choice is an error rather than a guess — someone else's work in progress
 * is the wrong place to read from, and a far worse place to write to.
 *
 * @param {string} refreshToken
 * @param {string} containerPath
 * @param {string} [input] name or numeric workspace ID
 */
export async function resolveWorkspace(refreshToken, containerPath, input) {
  const workspaces = await listWorkspaces(refreshToken, containerPath);
  if (workspaces.length === 0) {
    throw new GoogleApiError('This container has no workspaces.', 404, {});
  }

  if (input) {
    const raw = String(input).trim();
    const byId = workspaces.find((w) => String(w.workspaceId) === raw);
    if (byId) return byId;
    const want = normalise(raw);
    const byName = workspaces.filter((w) => normalise(w.name) === want);
    if (byName.length === 1) return byName[0];
    const partial = workspaces.filter((w) => normalise(w.name).includes(want));
    if (partial.length === 1) return partial[0];
    throw new GoogleApiError(
      `No workspace matches "${raw}". Workspaces: ${workspaces.map((w) => `${w.name} (${w.workspaceId})`).join(', ')}`,
      404,
      {}
    );
  }

  const dflt = workspaces.find((w) => normalise(w.name) === 'defaultworkspace');
  if (dflt) return dflt;
  if (workspaces.length === 1) return workspaces[0];
  throw new GoogleApiError(
    `This container has ${workspaces.length} workspaces and no default: ${workspaces
      .map((w) => `${w.name} (${w.workspaceId})`)
      .join(', ')}. Name the one to use.`,
    400,
    {}
  );
}

export function createWorkspace(refreshToken, containerPath, { name, description }) {
  return gtmApi(refreshToken, `${containerPath}/workspaces`, {
    method: 'POST',
    body: { name, description },
  });
}

export function getWorkspaceStatus(refreshToken, workspacePath) {
  return gtmApi(refreshToken, `${workspacePath}/status`);
}

/** Snapshot a workspace as a container version. Does not publish it. */
export function createVersion(refreshToken, workspacePath, { name, notes }) {
  return gtmApi(refreshToken, `${workspacePath}:create_version`, {
    method: 'POST',
    body: { name, notes },
  });
}

// ---------------------------------------------------------------------------
// Workspace entities
// ---------------------------------------------------------------------------

export const listTags = (rt, ws) => pageAll(rt, `${ws}/tags`, 'tag');
export const listTriggers = (rt, ws) => pageAll(rt, `${ws}/triggers`, 'trigger');
export const listVariables = (rt, ws) => pageAll(rt, `${ws}/variables`, 'variable');
export const listBuiltInVariables = (rt, ws) => pageAll(rt, `${ws}/built_in_variables`, 'builtInVariable');
export const listFolders = (rt, ws) => pageAll(rt, `${ws}/folders`, 'folder');
export const listTemplates = (rt, ws) => pageAll(rt, `${ws}/templates`, 'template');
export const listClients = (rt, ws) => pageAll(rt, `${ws}/clients`, 'client');

export const getEntity = (rt, path) => gtmApi(rt, path);

export const createTag = (rt, ws, tag) => gtmApi(rt, `${ws}/tags`, { method: 'POST', body: tag });
export const updateTag = (rt, path, tag, fingerprint) =>
  gtmApi(rt, path, { method: 'PUT', body: tag, query: fingerprint ? { fingerprint } : undefined });
export const deleteTag = (rt, path) => gtmApi(rt, path, { method: 'DELETE' });

export const createTrigger = (rt, ws, trigger) => gtmApi(rt, `${ws}/triggers`, { method: 'POST', body: trigger });
export const updateTrigger = (rt, path, trigger, fingerprint) =>
  gtmApi(rt, path, { method: 'PUT', body: trigger, query: fingerprint ? { fingerprint } : undefined });
export const deleteTrigger = (rt, path) => gtmApi(rt, path, { method: 'DELETE' });

export const createVariable = (rt, ws, variable) => gtmApi(rt, `${ws}/variables`, { method: 'POST', body: variable });
export const updateVariable = (rt, path, variable, fingerprint) =>
  gtmApi(rt, path, { method: 'PUT', body: variable, query: fingerprint ? { fingerprint } : undefined });
export const deleteVariable = (rt, path) => gtmApi(rt, path, { method: 'DELETE' });

export const enableBuiltInVariable = (rt, ws, type) =>
  gtmApi(rt, `${ws}/built_in_variables`, { method: 'POST', query: { type } });

// ---------------------------------------------------------------------------
// Versions, environments, destinations
// ---------------------------------------------------------------------------

export const listVersionHeaders = (rt, container) =>
  pageAll(rt, `${container}/version_headers`, 'containerVersionHeader', { includeDeleted: 'false' });
export const getLiveVersion = (rt, container) => gtmApi(rt, `${container}/versions:live`);
export const getVersion = (rt, container, versionId) => gtmApi(rt, `${container}/versions/${versionId}`);
export const listEnvironments = (rt, container) => pageAll(rt, `${container}/environments`, 'environment');
export const listDestinations = (rt, container) => pageAll(rt, `${container}/destinations`, 'destination');

// ---------------------------------------------------------------------------
// Shaping
// ---------------------------------------------------------------------------

/**
 * Pull a named parameter out of a GTM entity's parameter array.
 * @param {any} entity
 * @param {string} key
 */
export function param(entity, key) {
  const p = (entity?.parameter || []).find((x) => x.key === key);
  if (!p) return undefined;
  if (p.value !== undefined) return p.value;
  if (p.list) return p.list;
  if (p.map) return p.map;
  return undefined;
}

/** Every string anywhere inside an entity, for substring searching. */
export function flattenStrings(value, out = []) {
  if (value === null || value === undefined) return out;
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    out.push(String(value));
    return out;
  }
  if (Array.isArray(value)) {
    for (const v of value) flattenStrings(v, out);
    return out;
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value)) flattenStrings(v, out);
  }
  return out;
}

/**
 * Human-readable tag type. GTM uses internal type IDs ("ua", "gaawe", "html")
 * that mean nothing to a reader, and the model will otherwise report them
 * verbatim.
 */
const TAG_TYPES = {
  gaawc: 'Google tag (GA4 configuration)',
  gaawe: 'GA4 event',
  googtag: 'Google tag',
  ua: 'Universal Analytics (legacy)',
  html: 'Custom HTML',
  img: 'Custom image pixel',
  sp: 'Google Ads conversion tracking',
  awct: 'Google Ads conversion tracking',
  gclidw: 'Conversion linker',
  flc: 'Floodlight counter',
  fls: 'Floodlight sales',
  cvt_template: 'Custom template',
  bzi: 'LinkedIn insight',
  twitter_website_tag: 'X / Twitter pixel',
  pntr: 'Pinterest tag',
  baut: 'Microsoft Advertising UET',
  hjtc: 'Hotjar',
  cts: 'Crazy Egg',
  abtGoogleOptimizeAntiFlicker: 'Optimize anti-flicker',
  zone: 'Zone',
};

/** Human-readable trigger type. */
const TRIGGER_TYPES = {
  pageview: 'Page View',
  domReady: 'DOM Ready',
  windowLoaded: 'Window Loaded',
  click: 'All Elements click',
  linkClick: 'Just Links click',
  formSubmission: 'Form Submission',
  historyChange: 'History Change',
  jsError: 'JavaScript Error',
  customEvent: 'Custom Event',
  timer: 'Timer',
  scrollDepth: 'Scroll Depth',
  elementVisibility: 'Element Visibility',
  youTubeVideo: 'YouTube Video',
  triggerGroup: 'Trigger Group',
  always: 'Initialization / Consent',
  init: 'Initialization',
  consentInit: 'Consent Initialization',
  serverPageview: 'Server page view',
};

export const tagTypeLabel = (type) => TAG_TYPES[type] || type;
export const triggerTypeLabel = (type) => TRIGGER_TYPES[type] || type;

/**
 * A tag, small enough to list sixty of.
 * @param {any} tag
 * @param {Map<string,string>} [triggerNames] triggerId -> name
 * @param {Map<string,string>} [folderNames] folderId -> name
 */
export function summariseTag(tag, triggerNames = new Map(), folderNames = new Map()) {
  const names = (ids) =>
    (ids || []).map(
      (id) =>
        triggerNames.get(String(id)) ||
        // Reserved IDs above this range are GTM's own built-in triggers
        // (Initialization, Consent Initialization and friends). They are not
        // returned by triggers.list, so name them honestly rather than
        // guessing which is which.
        (Number(id) > 2147479000 ? `built-in trigger ${id}` : `trigger ${id}`)
    );
  const out = {
    tagId: tag.tagId,
    name: tag.name,
    type: tagTypeLabel(tag.type),
    rawType: tag.type,
    firesOn: names(tag.firingTriggerId),
    blockedBy: names(tag.blockingTriggerId),
  };
  if (tag.paused) out.paused = true;
  if (tag.parentFolderId) out.folder = folderNames.get(String(tag.parentFolderId)) || tag.parentFolderId;
  if (tag.notes) out.notes = tag.notes;

  // The handful of parameters worth seeing at a glance: what a tag actually
  // sends, and where.
  const measurementId = param(tag, 'measurementIdOverride') || param(tag, 'tagId') || param(tag, 'trackingId');
  if (typeof measurementId === 'string') out.measurementId = measurementId;
  const eventName = param(tag, 'eventName');
  if (typeof eventName === 'string') out.eventName = eventName;
  const conversionId = param(tag, 'conversionId');
  if (typeof conversionId === 'string') out.conversionId = conversionId;
  if (tag.consentSettings?.consentStatus && tag.consentSettings.consentStatus !== 'NOT_SET') {
    out.consent = tag.consentSettings.consentStatus;
  }
  if (tag.firingTriggerId?.length === 0 || tag.firingTriggerId === undefined) out.hasNoTrigger = true;
  return out;
}

export function summariseTrigger(trigger, folderNames = new Map()) {
  const out = {
    triggerId: trigger.triggerId,
    name: trigger.name,
    type: triggerTypeLabel(trigger.type),
    rawType: trigger.type,
  };
  const eventName = param(trigger, 'eventName') || trigger.customEventFilter?.[0]?.parameter?.find((p) => p.key === 'arg1')?.value;
  if (typeof eventName === 'string') out.eventName = eventName;
  const conditions = [...(trigger.filter || []), ...(trigger.customEventFilter || []), ...(trigger.autoEventFilter || [])];
  if (conditions.length) {
    out.conditions = conditions.map((f) => {
      const args = (f.parameter || []).map((p) => p.value);
      return `${args[0] ?? ''} ${f.type} ${args[1] ?? ''}`.trim();
    });
  }
  if (trigger.parentFolderId) out.folder = folderNames.get(String(trigger.parentFolderId)) || trigger.parentFolderId;
  if (trigger.notes) out.notes = trigger.notes;
  return out;
}

export function summariseVariable(variable, folderNames = new Map()) {
  const out = {
    variableId: variable.variableId,
    name: variable.name,
    type: variable.type,
  };
  // Variable value is the thing people are actually looking for — a cookie
  // name, a dataLayer key, a constant's value.
  for (const key of ['name', 'value', 'dataLayerVersion', 'cookieName', 'javascript', 'urlComponentType']) {
    const v = param(variable, key);
    if (typeof v !== 'string') continue;
    const trimmed = v.length > 200 ? v.slice(0, 200) + '…' : v;
    // For a Data Layer Variable or a cookie variable, the "name" parameter is
    // the key being read — the single most useful thing about the variable.
    if (key === 'name') out.reads = trimmed;
    else out[key] = trimmed;
  }
  if (variable.parentFolderId) out.folder = folderNames.get(String(variable.parentFolderId)) || variable.parentFolderId;
  if (variable.notes) out.notes = variable.notes;
  return out;
}

/** triggerId -> name, for turning firingTriggerId arrays into something readable. */
export function triggerNameMap(triggers) {
  const m = new Map();
  for (const t of triggers) m.set(String(t.triggerId), t.name);
  // GTM's built-in "All Pages" style triggers appear in firingTriggerId as
  // reserved IDs that are not in the trigger list.
  m.set('2147479553', 'All Pages (built-in)');
  return m;
}

export function folderNameMap(folders) {
  const m = new Map();
  for (const f of folders) m.set(String(f.folderId), f.name);
  return m;
}

export const _internal = { discoveryCache, normalise, TAG_TYPES, TRIGGER_TYPES };
