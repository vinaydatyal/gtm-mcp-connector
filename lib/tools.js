/**
 * The MCP tool surface.
 *
 * Each tool is defined with a JSON Schema that Claude reads directly, so the
 * descriptions here are doing real work: they are the only thing telling the
 * model that a workspace edit is not live, that a GA4 configuration tag and a
 * GA4 event tag are different things, and that "{{Page Path}}" is a variable
 * reference rather than a literal string.
 */

import { config } from './config.js';
import { GoogleApiError } from './google.js';
import {
  createTag,
  createTrigger,
  createVariable,
  createVersion,
  createWorkspace,
  deleteTag,
  deleteTrigger,
  deleteVariable,
  discover,
  enableBuiltInVariable,
  flattenStrings,
  folderNameMap,
  getLiveVersion,
  getWorkspaceStatus,
  listBuiltInVariables,
  listClients,
  listContainers,
  listDestinations,
  listEnvironments,
  listFolders,
  listTags,
  listTemplates,
  listTriggers,
  listVariables,
  listVersionHeaders,
  listWorkspaces,
  param,
  resolveContainer,
  resolveWorkspace,
  summariseTag,
  summariseTrigger,
  summariseVariable,
  tagTypeLabel,
  triggerNameMap,
  updateTag,
  updateTrigger,
  updateVariable,
} from './gtm.js';
import { log } from './util.js';

const MAX_RESPONSE_BYTES = 250_000;

export class ToolError extends Error {}

// ---------------------------------------------------------------------------
// Shared schema fragments
// ---------------------------------------------------------------------------

const containerProp = {
  container: {
    type: 'string',
    description:
      'Which container. Accepts the public ID ("GTM-ABC1234"), the container name as it appears in Tag Manager, or the numeric container ID. Call gtm_list_containers first if unsure.',
  },
  account: {
    type: 'string',
    description:
      'Optional numeric account ID the container belongs to. Resolving a container otherwise means listing containers once per account, which on a large portfolio takes several passes against the Tag Manager quota. Naming the account turns that into a single request. Use the numeric ID, not the name: account names repeat.',
  },
};

const workspaceProp = {
  workspace: {
    type: 'string',
    description:
      'Optional workspace name or numeric ID. Defaults to "Default Workspace", or the only workspace if there is just one. A workspace is a draft: nothing in it affects the live site until someone publishes it in the Tag Manager UI.',
  },
};

const fingerprintProp = {
  fingerprint: {
    type: 'string',
    description:
      'Optional. The fingerprint from the last read of this item. Supply it to make the edit fail rather than overwrite someone else\'s change made since then.',
  },
};

const parameterProp = {
  parameter: {
    type: 'array',
    description:
      'The GTM parameter array, exactly as the API expects it. Each entry is {type, key, value} for a scalar, {type:"LIST", key, list:[...]} for a list, or {type:"MAP", key, map:[...]} for a map. "type" for a scalar is "TEMPLATE" for text that may contain {{Variable}} references, "BOOLEAN" for true/false, "INTEGER" for a number. Example for a GA4 event tag: [{"type":"TAGREFERENCE","key":"measurementId","value":"Google tag"},{"type":"TEMPLATE","key":"eventName","value":"generate_lead"}].',
    items: { type: 'object', additionalProperties: true },
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Resolve the container and workspace an argument set is pointing at. */
async function resolveTarget(args, ctx, { needWorkspace = true } = {}) {
  if (!args.container) throw new ToolError('container is required. Call gtm_list_containers to see what is available.');
  const container = await resolveContainer(ctx.refreshToken, args.container, { account: args.account });
  if (!needWorkspace) return { container };
  const workspace = await resolveWorkspace(ctx.refreshToken, container.path, args.workspace);
  return { container, workspace };
}

/** Everything in a workspace, fetched together. */
async function loadWorkspace(refreshToken, workspacePath, { builtIn = true } = {}) {
  const [tags, triggers, variables, folders, builtInVariables] = await Promise.all([
    listTags(refreshToken, workspacePath),
    listTriggers(refreshToken, workspacePath),
    listVariables(refreshToken, workspacePath),
    listFolders(refreshToken, workspacePath).catch(() => []),
    builtIn ? listBuiltInVariables(refreshToken, workspacePath).catch(() => []) : Promise.resolve([]),
  ]);
  return { tags, triggers, variables, folders, builtInVariables };
}

/**
 * Serialise, and if the result is too big, drop items from the longest list
 * until it fits. A truncated answer that says so beats a response the
 * transport refuses to carry.
 */
function respond(payload, listKeys = []) {
  let text = JSON.stringify(payload, null, 2);
  if (text.length <= MAX_RESPONSE_BYTES) return text;

  const clone = JSON.parse(text);
  for (let pass = 0; pass < 20 && text.length > MAX_RESPONSE_BYTES; pass++) {
    // Shrink whichever list is currently longest.
    let target = null;
    let best = 0;
    for (const key of listKeys) {
      const arr = key.split('.').reduce((o, k) => (o ? o[k] : undefined), clone);
      if (Array.isArray(arr) && arr.length > best) {
        best = arr.length;
        target = { key, arr };
      }
    }
    if (!target || target.arr.length <= 1) break;
    const keep = Math.max(1, Math.floor(target.arr.length * 0.6));
    const dropped = target.arr.length - keep;
    target.arr.splice(keep);
    clone.truncated = clone.truncated || {};
    clone.truncated[target.key] = `${dropped} more omitted to fit the response limit; narrow the request to see them`;
    text = JSON.stringify(clone, null, 2);
  }
  return text;
}

/** Find a named entity in a list, by name or numeric ID. */
function findByNameOrId(list, input, idKey) {
  const raw = String(input || '').trim();
  if (!raw) throw new ToolError('A name or ID is required.');
  const byId = list.find((x) => String(x[idKey]) === raw);
  if (byId) return byId;
  const lower = raw.toLowerCase();
  const exact = list.filter((x) => String(x.name || '').toLowerCase() === lower);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw new ToolError(`"${raw}" matches ${exact.length} items. Use the numeric ID.`);
  const partial = list.filter((x) => String(x.name || '').toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new ToolError(
      `"${raw}" matches several: ${partial.map((x) => `${x.name} (${x[idKey]})`).join(', ')}. Be more specific.`
    );
  }
  throw new ToolError(`Nothing named "${raw}" here. Available: ${list.map((x) => x.name).join(', ') || '(none)'}`);
}

/** Turn trigger names into the IDs the API wants. */
function resolveTriggerIds(names, triggers) {
  if (!names || names.length === 0) return undefined;
  return names.map((n) => {
    const raw = String(n).trim();
    if (/^\d+$/.test(raw)) return raw;
    if (/^all ?pages$/i.test(raw)) return '2147479553';
    if (/^(consent )?initialization$/i.test(raw)) {
      throw new ToolError(
        `"${raw}" is one of Tag Manager's built-in triggers, which the API does not list by name. Open the trigger in the Tag Manager UI and pass its numeric ID instead.`
      );
    }
    const found = triggers.find((t) => String(t.name).toLowerCase() === raw.toLowerCase());
    if (found) return String(found.triggerId);
    const partial = triggers.filter((t) => String(t.name).toLowerCase().includes(raw.toLowerCase()));
    if (partial.length === 1) return String(partial[0].triggerId);
    throw new ToolError(
      `No trigger named "${raw}". Triggers in this workspace: ${triggers.map((t) => t.name).join(', ') || '(none)'}. Create it first with gtm_create_trigger, or use "All Pages".`
    );
  });
}

/** Every {{Variable}} reference inside an entity. */
function variableRefs(entity) {
  const refs = new Set();
  for (const s of flattenStrings(entity)) {
    for (const m of s.matchAll(/\{\{([^}]{1,120})\}\}/g)) refs.add(m[1].trim());
  }
  return refs;
}

function describeContainer(c) {
  return {
    name: c.name,
    publicId: c.publicId,
    containerId: c.containerId,
    accountId: c.accountId,
    account: c.accountName,
    type: (c.usageContext || []).join(', ') || 'unknown',
    domains: c.domainName || undefined,
    path: c.path,
    tagManagerUrl: c.tagManagerUrl,
  };
}

function requireWrite() {
  if (!config.enableWrite) {
    throw new ToolError(
      'This connector is in read-only mode. Set GTM_ENABLE_WRITE=true on the server and reconnect the connector to allow workspace edits.'
    );
  }
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const TOOLS = [
  // -------------------------------------------------------------- discovery
  {
    name: 'gtm_list_containers',
    title: 'List Tag Manager accounts and containers',
    description:
      'List the Tag Manager accounts and containers the signed-in Google account can see, with public IDs (GTM-XXXXXXX), container type (web, server, iOS, Android) and the account each belongs to. Start here when the container is not known. Containers are enumerated one account at a time against a quota of 25 requests per 100 seconds, so on a large portfolio the first call returns a partial list and says so in "indexComplete" — call again to continue, or pass account to list one account directly. Pass refresh:true after creating a container.',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', description: 'Bypass the cache and re-read from the API.' },
        account: {
          type: 'string',
          description:
            'Optional numeric account ID. Lists just that account\'s containers in a single request instead of walking the whole portfolio.',
        },
      },
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const { accounts, containers, complete, indexed, totalAccounts, remaining, unreadable } = await discover(
        ctx.refreshToken,
        Boolean(args.refresh),
        args.account ? { budget: 0 } : {}
      );

      // An account hint means one request rather than a walk.
      let shown = containers;
      let scopedTo;
      if (args.account) {
        const match = accounts.find((a) => String(a.accountId) === String(args.account).trim());
        if (!match) {
          throw new ToolError(
            `No Tag Manager account with ID "${args.account}". Call gtm_list_containers without an account to see the accounts available.`
          );
        }
        scopedTo = { accountId: match.accountId, name: match.name };
        shown = await listContainers(ctx.refreshToken, match.path).then((list) =>
          list.map((c) => ({ ...c, accountName: match.name }))
        );
      }

      const body = {
        account: ctx.email,
        accounts: accounts.map((a) => ({ accountId: a.accountId, name: a.name, path: a.path })),
        containerCount: shown.length,
        containers: shown.map(describeContainer),
      };
      if (scopedTo) {
        body.scopedToAccount = scopedTo;
      } else {
        body.indexComplete = complete;
        if (!complete) {
          body.indexProgress = `${indexed} of ${totalAccounts} accounts enumerated, ${remaining} remaining`;
          body.note =
            'This is a PARTIAL list — a container absent from it has not been ruled out, only not looked for yet. ' +
            'Progress is saved: call again to enumerate more accounts, or pass account:"<accountId>" to read one account directly.';
        }
      }
      if (unreadable?.length) body.unreadableAccounts = unreadable;

      return respond(body, ['containers']);
    },
  },

  {
    name: 'gtm_container_overview',
    title: 'Describe a container',
    description:
      'One call for the state of a container: its details, every workspace, how many unpublished changes each workspace has, the live published version and when it went live, the version history length, environments, and linked GA4 destinations. Use this before any other question about a container — it usually answers "is this set up correctly" on its own, and it says whether the workspace differs from what is live.',
    inputSchema: {
      type: 'object',
      properties: { ...containerProp },
      required: ['container'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const { container } = await resolveTarget(args, ctx, { needWorkspace: false });
      const rt = ctx.refreshToken;

      const [workspaces, versionHeaders, environments, destinations, live] = await Promise.all([
        listWorkspaces(rt, container.path),
        listVersionHeaders(rt, container.path).catch(() => []),
        listEnvironments(rt, container.path).catch(() => []),
        listDestinations(rt, container.path).catch(() => []),
        getLiveVersion(rt, container.path).catch((e) => ({ _error: e.message })),
      ]);

      // Pending-change count per workspace, which is the thing people actually
      // want to know: is there unpublished work sitting here.
      const workspaceInfo = await Promise.all(
        workspaces.map(async (w) => {
          const info = {
            workspaceId: w.workspaceId,
            name: w.name,
            description: w.description || undefined,
          };
          try {
            const status = await getWorkspaceStatus(rt, w.path);
            const changes = status.workspaceChange || [];
            info.unpublishedChanges = changes.length;
            if (changes.length) {
              info.changedItems = changes.slice(0, 25).map((c) => {
                const entity = c.tag || c.trigger || c.variable || c.folder || c.client || c.builtInVariable || {};
                const kind = c.tag ? 'tag' : c.trigger ? 'trigger' : c.variable ? 'variable' : c.folder ? 'folder' : c.client ? 'client' : 'item';
                return `${c.changeStatus || 'changed'} ${kind}: ${entity.name || entity.type || 'unnamed'}`;
              });
            }
            if ((status.mergeConflict || []).length) info.mergeConflicts = status.mergeConflict.length;
          } catch (e) {
            info.statusError = e.message;
          }
          return info;
        })
      );

      const liveSummary = live?._error
        ? { error: live._error }
        : {
            versionId: live.containerVersionId,
            name: live.name || undefined,
            description: live.description || undefined,
            publishedAt: live.fingerprint ? new Date(Number(live.fingerprint)).toISOString() : undefined,
            tags: (live.tag || []).length,
            triggers: (live.trigger || []).length,
            variables: (live.variable || []).length,
            builtInVariables: (live.builtInVariable || []).length,
            tagTypes: countBy((live.tag || []).map((t) => tagTypeLabel(t.type))),
          };

      return respond(
        {
          container: describeContainer(container),
          liveVersion: liveSummary,
          versionHistoryCount: versionHeaders.length,
          workspaces: workspaceInfo,
          environments: environments.map((e) => ({
            name: e.name,
            type: e.type,
            versionId: e.containerVersionId,
            url: e.url || undefined,
          })),
          ga4Destinations: destinations.map((d) => ({ name: d.name, destinationId: d.destinationId })),
          note: 'Workspace changes are drafts. Nothing reaches the site until a version is published in the Tag Manager UI.',
        },
        ['workspaces']
      );
    },
  },

  // ------------------------------------------------------------------ tags
  {
    name: 'gtm_list_tags',
    title: 'List tags in a workspace',
    description:
      'List the tags in a workspace as summaries: name, readable type, which triggers fire and block them, whether they are paused, and the measurement ID, event name or conversion ID where the tag has one. Filter by type or name substring when a container is large. Use gtm_get_item for one tag\'s full configuration.',
    inputSchema: {
      type: 'object',
      properties: {
        ...containerProp,
        ...workspaceProp,
        type: {
          type: 'string',
          description:
            'Optional GTM type filter, matched against both the internal type and its readable label. Useful values: "gaawc" (GA4 configuration / Google tag), "gaawe" (GA4 event), "html" (Custom HTML), "ua" (legacy Universal Analytics), "awct" (Google Ads conversion).',
        },
        name_contains: { type: 'string', description: 'Optional case-insensitive substring filter on the tag name.' },
        paused_only: { type: 'boolean', description: 'Only return paused tags.' },
      },
      required: ['container'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const { container, workspace } = await resolveTarget(args, ctx);
      const { tags, triggers, folders } = await loadWorkspace(ctx.refreshToken, workspace.path, { builtIn: false });
      const tnames = triggerNameMap(triggers);
      const fnames = folderNameMap(folders);

      let rows = tags.map((t) => summariseTag(t, tnames, fnames));
      if (args.type) {
        const want = String(args.type).toLowerCase();
        rows = rows.filter((r) => r.rawType.toLowerCase() === want || r.type.toLowerCase().includes(want));
      }
      if (args.name_contains) {
        const want = String(args.name_contains).toLowerCase();
        rows = rows.filter((r) => r.name.toLowerCase().includes(want));
      }
      if (args.paused_only) rows = rows.filter((r) => r.paused);

      return respond(
        {
          container: container.publicId,
          workspace: workspace.name,
          totalTagsInWorkspace: tags.length,
          returned: rows.length,
          typeBreakdown: countBy(tags.map((t) => tagTypeLabel(t.type))),
          tags: rows,
        },
        ['tags']
      );
    },
  },

  {
    name: 'gtm_list_triggers',
    title: 'List triggers in a workspace',
    description:
      'List the triggers in a workspace with their readable type, firing conditions, and the event name for custom-event triggers. Also reports which triggers no tag uses, which is the usual cause of a trigger that looks configured but does nothing.',
    inputSchema: {
      type: 'object',
      properties: { ...containerProp, ...workspaceProp },
      required: ['container'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const { container, workspace } = await resolveTarget(args, ctx);
      const { tags, triggers, folders } = await loadWorkspace(ctx.refreshToken, workspace.path, { builtIn: false });
      const fnames = folderNameMap(folders);

      const used = new Set();
      for (const t of tags) {
        for (const id of [...(t.firingTriggerId || []), ...(t.blockingTriggerId || [])]) used.add(String(id));
      }

      const rows = triggers.map((t) => {
        const row = summariseTrigger(t, fnames);
        const usedBy = tags.filter((tag) => (tag.firingTriggerId || []).map(String).includes(String(t.triggerId)));
        row.firesTags = usedBy.map((tag) => tag.name);
        if (!used.has(String(t.triggerId))) row.unusedByAnyTag = true;
        return row;
      });

      return respond(
        {
          container: container.publicId,
          workspace: workspace.name,
          triggerCount: triggers.length,
          unusedCount: rows.filter((r) => r.unusedByAnyTag).length,
          triggers: rows,
        },
        ['triggers']
      );
    },
  },

  {
    name: 'gtm_list_variables',
    title: 'List variables in a workspace',
    description:
      'List the user-defined variables in a workspace with their type and the value that matters for that type (dataLayer key, cookie name, constant value, URL component). Optionally includes the enabled built-in variables. Also flags variables nothing references, and {{references}} that point at a variable which does not exist — a broken reference silently resolves to empty at runtime.',
    inputSchema: {
      type: 'object',
      properties: {
        ...containerProp,
        ...workspaceProp,
        include_built_in: { type: 'boolean', description: 'Also list the enabled built-in variables. Default true.' },
      },
      required: ['container'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const { container, workspace } = await resolveTarget(args, ctx);
      const includeBuiltIn = args.include_built_in !== false;
      const { tags, triggers, variables, folders, builtInVariables } = await loadWorkspace(
        ctx.refreshToken,
        workspace.path,
        { builtIn: includeBuiltIn }
      );
      const fnames = folderNameMap(folders);

      const referenced = new Set();
      for (const entity of [...tags, ...triggers, ...variables]) {
        for (const r of variableRefs(entity)) referenced.add(r);
      }

      const definedNames = new Set(variables.map((v) => v.name));
      const builtInNames = new Set(builtInVariables.map((v) => v.name));

      const rows = variables.map((v) => {
        const row = summariseVariable(v, fnames);
        if (!referenced.has(v.name)) row.unreferenced = true;
        return row;
      });

      const broken = [...referenced].filter((r) => !definedNames.has(r) && !builtInNames.has(r));

      return respond(
        {
          container: container.publicId,
          workspace: workspace.name,
          variableCount: variables.length,
          variables: rows,
          builtInVariables: includeBuiltIn ? builtInVariables.map((v) => ({ name: v.name, type: v.type })) : undefined,
          brokenReferences: broken.length
            ? {
                note: 'These {{names}} are used somewhere but no variable or enabled built-in variable defines them. At runtime they resolve to empty. Some may be enabled built-ins this account cannot list, so confirm in the UI before changing anything.',
                names: broken,
              }
            : undefined,
        },
        ['variables', 'builtInVariables']
      );
    },
  },

  {
    name: 'gtm_get_item',
    title: 'Get one tag, trigger, variable, template or client in full',
    description:
      'Return the complete API object for one named item, including its full parameter array, consent settings, fingerprint and firing options. Use this when a summary is not enough — reading the actual configuration of a tag, or getting the fingerprint needed for a safe edit.',
    inputSchema: {
      type: 'object',
      properties: {
        ...containerProp,
        ...workspaceProp,
        kind: {
          type: 'string',
          enum: ['tag', 'trigger', 'variable', 'template', 'client'],
          description: 'What kind of item to fetch.',
        },
        name: { type: 'string', description: 'The item name as it appears in Tag Manager, or its numeric ID.' },
      },
      required: ['container', 'kind', 'name'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const { container, workspace } = await resolveTarget(args, ctx);
      const rt = ctx.refreshToken;
      const kind = args.kind;

      const loaders = {
        tag: [listTags, 'tagId'],
        trigger: [listTriggers, 'triggerId'],
        variable: [listVariables, 'variableId'],
        template: [listTemplates, 'templateId'],
        client: [listClients, 'clientId'],
      };
      const [loader, idKey] = loaders[kind];
      const list = await loader(rt, workspace.path);
      const item = findByNameOrId(list, args.name, idKey);

      const out = { container: container.publicId, workspace: workspace.name, kind, item };

      // A tag is much easier to read with its trigger names resolved.
      if (kind === 'tag') {
        const triggers = await listTriggers(rt, workspace.path);
        const tnames = triggerNameMap(triggers);
        out.firesOn = (item.firingTriggerId || []).map((id) => tnames.get(String(id)) || `trigger ${id}`);
        out.blockedBy = (item.blockingTriggerId || []).map((id) => tnames.get(String(id)) || `trigger ${id}`);
      }
      return respond(out);
    },
  },

  // ---------------------------------------------------------------- search
  {
    name: 'gtm_search',
    title: 'Search a container for a string',
    description:
      'Search every tag, trigger and variable in a workspace for a string, anywhere in its configuration — a measurement ID, a conversion ID, a domain, a dataLayer key, a snippet of custom HTML, an old property ID. This is the tool for migration and cleanup work: finding every tag that still points at an old GA property or a domain that is changing is otherwise a manual crawl through the whole container.',
    inputSchema: {
      type: 'object',
      properties: {
        ...containerProp,
        ...workspaceProp,
        query: { type: 'string', description: 'The string to look for. Case-insensitive substring match.' },
      },
      required: ['container', 'query'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const { container, workspace } = await resolveTarget(args, ctx);
      const needle = String(args.query || '').toLowerCase();
      if (needle.length < 2) throw new ToolError('query must be at least 2 characters.');

      const { tags, triggers, variables } = await loadWorkspace(ctx.refreshToken, workspace.path, { builtIn: false });
      const tnames = triggerNameMap(triggers);

      const hits = (list, kind, idKey) =>
        list
          .map((item) => {
            const matches = flattenStrings(item).filter((s) => s.toLowerCase().includes(needle));
            if (!matches.length) return null;
            return {
              kind,
              id: item[idKey],
              name: item.name,
              type: kind === 'tag' ? tagTypeLabel(item.type) : item.type,
              // Show where it matched, trimmed: a custom HTML tag can be
              // thousands of characters and only one line is relevant.
              matchedIn: [...new Set(matches)].slice(0, 5).map((s) => (s.length > 300 ? s.slice(0, 300) + '…' : s)),
              firesOn: kind === 'tag' ? (item.firingTriggerId || []).map((id) => tnames.get(String(id)) || id) : undefined,
              paused: kind === 'tag' && item.paused ? true : undefined,
            };
          })
          .filter(Boolean);

      const results = [...hits(tags, 'tag', 'tagId'), ...hits(triggers, 'trigger', 'triggerId'), ...hits(variables, 'variable', 'variableId')];

      return respond(
        {
          container: container.publicId,
          workspace: workspace.name,
          query: args.query,
          matchCount: results.length,
          searched: { tags: tags.length, triggers: triggers.length, variables: variables.length },
          results,
        },
        ['results']
      );
    },
  },

  // ----------------------------------------------------------------- audit
  {
    name: 'gtm_audit',
    title: 'Audit a container for configuration problems',
    description:
      'Check a workspace for the faults that actually break tracking: tags with no firing trigger, duplicate or conflicting GA4 configuration tags, legacy Universal Analytics tags, paused tags, {{variable}} references that resolve to nothing, triggers and variables nothing uses, custom HTML tags worth reviewing, missing consent settings, and unpublished changes sitting in the workspace. Each finding says what it is and why it matters. Run this first on any container that is new to you, or when analytics numbers look wrong.',
    inputSchema: {
      type: 'object',
      properties: { ...containerProp, ...workspaceProp },
      required: ['container'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const { container, workspace } = await resolveTarget(args, ctx);
      const rt = ctx.refreshToken;
      const { tags, triggers, variables, builtInVariables } = await loadWorkspace(rt, workspace.path);
      const tnames = triggerNameMap(triggers);

      const findings = [];
      const add = (severity, issue, detail, items) => findings.push({ severity, issue, detail, items });

      // --- tags that cannot fire -------------------------------------------
      const noTrigger = tags.filter((t) => !(t.firingTriggerId || []).length);
      if (noTrigger.length) {
        add('high', 'Tags with no firing trigger', 'These tags can never fire. Either they are unfinished or they were orphaned when a trigger was deleted.', noTrigger.map((t) => t.name));
      }

      const paused = tags.filter((t) => t.paused);
      if (paused.length) {
        add('medium', 'Paused tags', 'Paused tags stay in the container but never fire. Worth confirming each pause is deliberate.', paused.map((t) => t.name));
      }

      // --- GA4 configuration sanity ----------------------------------------
      const configTags = tags.filter((t) => t.type === 'gaawc' || t.type === 'googtag');
      const measurementIds = new Set();
      for (const t of configTags) {
        const id = param(t, 'tagId') || param(t, 'measurementId');
        if (typeof id === 'string') measurementIds.add(id);
      }
      if (configTags.length === 0) {
        add('high', 'No Google tag / GA4 configuration tag', 'Nothing in this workspace initialises GA4, so GA4 event tags will not report. Check whether the Google tag is installed outside Tag Manager before acting on this.', []);
      } else if (configTags.filter((t) => !t.paused).length > 1) {
        add(
          'high',
          'More than one active Google tag / GA4 configuration tag',
          'Two configuration tags firing on the same page double-count page views and sessions. This is the most common cause of inflated GA4 traffic.',
          configTags.filter((t) => !t.paused).map((t) => `${t.name} (${param(t, 'tagId') || param(t, 'measurementId') || 'no ID set'})`)
        );
      }
      if (measurementIds.size > 1) {
        add('medium', 'Several different measurement IDs configured', 'The container sends to more than one GA4 property. Deliberate for cross-property setups, a misconfiguration otherwise.', [...measurementIds]);
      }

      // --- legacy ----------------------------------------------------------
      const ua = tags.filter((t) => t.type === 'ua');
      if (ua.length) {
        add('medium', 'Legacy Universal Analytics tags', 'Universal Analytics stopped processing data in 2023. These tags fire and do nothing, costing page weight. Safe to remove once confirmed.', ua.map((t) => t.name));
      }
      const floodlight = tags.filter((t) => t.type === 'flc' || t.type === 'fls');
      if (floodlight.length) {
        add('low', 'Floodlight tags present', 'Confirm these are still part of an active campaign.', floodlight.map((t) => t.name));
      }

      // --- custom HTML -----------------------------------------------------
      const html = tags.filter((t) => t.type === 'html');
      if (html.length) {
        const firingOnAllPages = html.filter((t) => (t.firingTriggerId || []).map(String).includes('2147479553'));
        add(
          'low',
          'Custom HTML tags',
          `Custom HTML runs arbitrary JavaScript on the page and is the usual source of performance and consent problems. ${firingOnAllPages.length} of these fire on All Pages.`,
          html.map((t) => `${t.name}${(t.firingTriggerId || []).map(String).includes('2147479553') ? ' (All Pages)' : ''}`)
        );
      }

      // --- consent ---------------------------------------------------------
      const withConsent = tags.filter((t) => t.consentSettings?.consentStatus === 'NEEDED');
      if (withConsent.length > 0) {
        const without = tags.filter(
          (t) => !t.consentSettings || t.consentSettings.consentStatus === 'NOT_SET'
        );
        if (without.length) {
          add(
            'medium',
            'Inconsistent consent settings',
            'Some tags declare required consent and others do not. In a container using consent mode, the ones with no setting fire regardless of consent state.',
            without.slice(0, 40).map((t) => t.name)
          );
        }
      }

      // --- references ------------------------------------------------------
      const referenced = new Set();
      for (const e of [...tags, ...triggers, ...variables]) for (const r of variableRefs(e)) referenced.add(r);
      const defined = new Set(variables.map((v) => v.name));
      const builtIn = new Set(builtInVariables.map((v) => v.name));
      const broken = [...referenced].filter((r) => !defined.has(r) && !builtIn.has(r));
      if (broken.length) {
        add('high', 'Broken variable references', 'These {{names}} are used but not defined by any variable or enabled built-in variable, so they resolve to empty at runtime. Enable the built-in variable or create the variable. Built-ins this account cannot list may appear here falsely — confirm in the UI.', broken);
      }

      const unusedVars = variables.filter((v) => !referenced.has(v.name));
      if (unusedVars.length) {
        add('low', 'Variables nothing references', 'Harmless, but they make the container harder to read. Candidates for cleanup.', unusedVars.map((v) => v.name));
      }

      const usedTriggers = new Set();
      for (const t of tags) for (const id of [...(t.firingTriggerId || []), ...(t.blockingTriggerId || [])]) usedTriggers.add(String(id));
      const unusedTriggers = triggers.filter((t) => !usedTriggers.has(String(t.triggerId)));
      if (unusedTriggers.length) {
        add('low', 'Triggers no tag uses', 'These fire nothing. Often left behind after a tag was deleted or retriggered.', unusedTriggers.map((t) => t.name));
      }

      // --- duplicate names -------------------------------------------------
      const dupes = Object.entries(countBy(tags.map((t) => t.name))).filter(([, n]) => n > 1);
      if (dupes.length) {
        add('medium', 'Duplicate tag names', 'Two tags with the same name are a reliable way to edit the wrong one.', dupes.map(([name, n]) => `${name} (${n})`));
      }

      // --- unpublished work ------------------------------------------------
      try {
        const status = await getWorkspaceStatus(rt, workspace.path);
        const changes = status.workspaceChange || [];
        if (changes.length) {
          add('medium', 'Unpublished changes in this workspace', 'This workspace differs from what is live. Everything above describes the draft, not the site, until a version is published.', changes.slice(0, 30).map((c) => {
            const e = c.tag || c.trigger || c.variable || c.folder || c.client || {};
            return `${c.changeStatus}: ${e.name || e.type || 'item'}`;
          }));
        }
        if ((status.mergeConflict || []).length) {
          add('high', 'Merge conflicts', 'This workspace conflicts with changes published since it was created. Resolve in the Tag Manager UI before editing further.', []);
        }
      } catch (e) {
        log('warn', 'audit: workspace status failed', { error: e.message });
      }

      const bySeverity = { high: 0, medium: 0, low: 0 };
      for (const f of findings) bySeverity[f.severity]++;

      return respond(
        {
          container: describeContainer(container),
          workspace: workspace.name,
          scanned: { tags: tags.length, triggers: triggers.length, variables: variables.length, builtInVariables: builtInVariables.length },
          summary: bySeverity,
          clean: findings.length === 0 || undefined,
          findings,
          note: 'A finding is a thing to check, not necessarily a fault. Confirm against the site and the client\'s intent before changing anything.',
        },
        ['findings']
      );
    },
  },

  // -------------------------------------------------------------- versions
  {
    name: 'gtm_list_versions',
    title: 'List container versions',
    description:
      'List the container version history — version ID, name, and how many tags, triggers and variables each contained — and say which version is live. Use this to see when a container last changed and what the live configuration contains, which is what matters when a tracking problem started on a particular date.',
    inputSchema: {
      type: 'object',
      properties: {
        ...containerProp,
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many recent versions to return. Default 25.' },
      },
      required: ['container'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const { container } = await resolveTarget(args, ctx, { needWorkspace: false });
      const rt = ctx.refreshToken;
      const [headers, live] = await Promise.all([
        listVersionHeaders(rt, container.path),
        getLiveVersion(rt, container.path).catch(() => null),
      ]);
      const limit = args.limit || 25;
      const sorted = [...headers].sort((a, b) => Number(b.containerVersionId) - Number(a.containerVersionId));

      return respond(
        {
          container: container.publicId,
          liveVersionId: live?.containerVersionId,
          versionCount: headers.length,
          versions: sorted.slice(0, limit).map((v) => ({
            versionId: v.containerVersionId,
            name: v.name || undefined,
            live: live && v.containerVersionId === live.containerVersionId ? true : undefined,
            tags: Number(v.numTags || 0),
            triggers: Number(v.numTriggers || 0),
            variables: Number(v.numVariables || 0),
          })),
        },
        ['versions']
      );
    },
  },

  {
    name: 'gtm_workspace_changes',
    title: 'List unpublished changes in a workspace',
    description:
      'Show exactly what a workspace changes relative to the live container: each added, updated or deleted tag, trigger and variable, plus any merge conflicts. Use this to review draft work before someone publishes it, or to explain why the live site does not match the container.',
    inputSchema: {
      type: 'object',
      properties: { ...containerProp, ...workspaceProp },
      required: ['container'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      const { container, workspace } = await resolveTarget(args, ctx);
      const status = await getWorkspaceStatus(ctx.refreshToken, workspace.path);
      const changes = (status.workspaceChange || []).map((c) => {
        const kind = c.tag ? 'tag' : c.trigger ? 'trigger' : c.variable ? 'variable' : c.folder ? 'folder' : c.client ? 'client' : c.builtInVariable ? 'builtInVariable' : 'item';
        const e = c.tag || c.trigger || c.variable || c.folder || c.client || c.builtInVariable || {};
        return {
          change: c.changeStatus,
          kind,
          name: e.name || undefined,
          type: kind === 'tag' ? tagTypeLabel(e.type) : e.type,
          id: e.tagId || e.triggerId || e.variableId || e.folderId || e.clientId || undefined,
        };
      });

      return respond(
        {
          container: container.publicId,
          workspace: workspace.name,
          changeCount: changes.length,
          changes,
          mergeConflicts: (status.mergeConflict || []).length || undefined,
          note: changes.length
            ? 'These are drafts. Publishing happens in the Tag Manager UI — this connector cannot publish.'
            : 'This workspace matches the live container.',
        },
        ['changes']
      );
    },
  },

  // ----------------------------------------------------------------- write
  {
    name: 'gtm_create_workspace',
    title: 'Create a workspace',
    description:
      'Create a new workspace in a container. Do this before a set of related edits so the work is isolated from whatever else is in the Default Workspace and can be reviewed or discarded as a unit.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...containerProp,
        name: { type: 'string', description: 'Workspace name. Something that says what the work is, e.g. "GA4 event cleanup Nov 2026".' },
        description: { type: 'string', description: 'Optional description.' },
      },
      required: ['container', 'name'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      requireWrite();
      const { container } = await resolveTarget(args, ctx, { needWorkspace: false });
      const ws = await createWorkspace(ctx.refreshToken, container.path, { name: args.name, description: args.description });
      return respond({
        created: 'workspace',
        container: container.publicId,
        workspaceId: ws.workspaceId,
        name: ws.name,
        tagManagerUrl: ws.tagManagerUrl,
      });
    },
  },

  {
    name: 'gtm_create_tag',
    title: 'Create a tag',
    description:
      'Create a tag in a workspace. The edit lands in the draft workspace only — it does not affect the live site until someone publishes in the Tag Manager UI, which this connector cannot do. Give firing triggers by name and they are resolved to IDs; "All Pages" works without the trigger existing. Read an existing tag of the same type with gtm_get_item first to copy its parameter shape rather than guessing it.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...containerProp,
        ...workspaceProp,
        name: { type: 'string', description: 'Tag name.' },
        type: {
          type: 'string',
          description:
            'GTM tag type ID. Common ones: "gaawe" (GA4 event), "gaawc" (GA4 configuration / Google tag), "googtag" (Google tag), "html" (Custom HTML), "awct" (Google Ads conversion), "gclidw" (Conversion linker).',
        },
        ...parameterProp,
        firing_trigger_names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Trigger names (or numeric IDs) that fire this tag. "All Pages" is understood. Required for a tag that should do anything.',
        },
        blocking_trigger_names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional trigger names that block this tag.',
        },
        notes: { type: 'string', description: 'Optional notes. Worth writing: say why the tag exists and who asked for it.' },
        paused: { type: 'boolean', description: 'Create the tag paused. Useful for staging a change for review.' },
        consent_status: {
          type: 'string',
          enum: ['NOT_SET', 'NEEDED'],
          description: 'Consent setting. NEEDED means the tag waits for consent before firing.',
        },
      },
      required: ['container', 'name', 'type'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      requireWrite();
      const { container, workspace } = await resolveTarget(args, ctx);
      const triggers = await listTriggers(ctx.refreshToken, workspace.path);

      const tag = {
        name: args.name,
        type: args.type,
        parameter: args.parameter || [],
      };
      const firing = resolveTriggerIds(args.firing_trigger_names, triggers);
      if (firing) tag.firingTriggerId = firing;
      const blocking = resolveTriggerIds(args.blocking_trigger_names, triggers);
      if (blocking) tag.blockingTriggerId = blocking;
      if (args.notes) tag.notes = args.notes;
      if (args.paused) tag.paused = true;
      if (args.consent_status) tag.consentSettings = { consentStatus: args.consent_status };

      const created = await createTag(ctx.refreshToken, workspace.path, tag);
      const tnames = triggerNameMap(triggers);
      return respond({
        created: 'tag',
        container: container.publicId,
        workspace: workspace.name,
        tag: summariseTag(created, tnames),
        live: false,
        note: 'Draft only. Publish in the Tag Manager UI to make this live.',
        tagManagerUrl: workspace.tagManagerUrl,
      });
    },
  },

  {
    name: 'gtm_update_tag',
    title: 'Update, pause or resume a tag',
    description:
      'Change an existing tag in a workspace: rename it, replace its parameters, change which triggers fire it, pause or resume it, or set consent. Only the fields given are changed; everything else is carried over from the current tag. Pausing a tag is the safe way to stop it firing — it is reversible and leaves the configuration intact. The change stays in the draft workspace until published in the UI.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...containerProp,
        ...workspaceProp,
        name: { type: 'string', description: 'Which tag to change: its current name or numeric ID.' },
        new_name: { type: 'string', description: 'Optional new name.' },
        ...parameterProp,
        firing_trigger_names: { type: 'array', items: { type: 'string' }, description: 'Optional replacement firing triggers, by name or ID.' },
        blocking_trigger_names: { type: 'array', items: { type: 'string' }, description: 'Optional replacement blocking triggers.' },
        paused: { type: 'boolean', description: 'true pauses the tag, false resumes it.' },
        notes: { type: 'string', description: 'Optional notes.' },
        consent_status: { type: 'string', enum: ['NOT_SET', 'NEEDED'], description: 'Optional consent setting.' },
        ...fingerprintProp,
      },
      required: ['container', 'name'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      requireWrite();
      const { container, workspace } = await resolveTarget(args, ctx);
      const rt = ctx.refreshToken;
      const [tags, triggers] = await Promise.all([listTags(rt, workspace.path), listTriggers(rt, workspace.path)]);
      const current = findByNameOrId(tags, args.name, 'tagId');

      // PUT replaces the object, so start from what is there.
      const next = { ...current };
      delete next.path;
      delete next.fingerprint;
      delete next.accountId;
      delete next.containerId;
      delete next.workspaceId;
      delete next.tagManagerUrl;

      if (args.new_name) next.name = args.new_name;
      if (args.parameter) next.parameter = args.parameter;
      const firing = resolveTriggerIds(args.firing_trigger_names, triggers);
      if (firing) next.firingTriggerId = firing;
      const blocking = resolveTriggerIds(args.blocking_trigger_names, triggers);
      if (blocking) next.blockingTriggerId = blocking;
      if (args.paused !== undefined) next.paused = args.paused;
      if (args.notes !== undefined) next.notes = args.notes;
      if (args.consent_status) next.consentSettings = { consentStatus: args.consent_status };

      const updated = await updateTag(rt, current.path, next, args.fingerprint);
      return respond({
        updated: 'tag',
        container: container.publicId,
        workspace: workspace.name,
        was: summariseTag(current, triggerNameMap(triggers)),
        now: summariseTag(updated, triggerNameMap(triggers)),
        live: false,
        note: 'Draft only. Publish in the Tag Manager UI to make this live.',
      });
    },
  },

  {
    name: 'gtm_create_trigger',
    title: 'Create a trigger',
    description:
      'Create a trigger in a workspace. Common types: "pageview", "customEvent" (with eventName), "click", "linkClick", "formSubmission", "elementVisibility", "scrollDepth". Conditions go in the filter array as {type, parameter:[{type:"TEMPLATE",key:"arg0",value:"{{Page Path}}"},{type:"TEMPLATE",key:"arg1",value:"/thank-you"}]}, where type is one of equals, contains, startsWith, endsWith, matchRegex, greater, less. Draft only until published.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...containerProp,
        ...workspaceProp,
        name: { type: 'string', description: 'Trigger name.' },
        type: { type: 'string', description: 'GTM trigger type, e.g. "customEvent", "pageview", "formSubmission", "elementVisibility".' },
        event_name: { type: 'string', description: 'For customEvent triggers: the dataLayer event name to listen for.' },
        filter: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Optional firing conditions, in GTM filter format.' },
        ...parameterProp,
        notes: { type: 'string', description: 'Optional notes.' },
      },
      required: ['container', 'name', 'type'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      requireWrite();
      const { container, workspace } = await resolveTarget(args, ctx);
      const trigger = { name: args.name, type: args.type };
      if (args.parameter) trigger.parameter = args.parameter;
      if (args.filter) trigger.filter = args.filter;
      if (args.notes) trigger.notes = args.notes;
      if (args.event_name) {
        if (args.type === 'customEvent') {
          trigger.customEventFilter = [
            {
              type: 'equals',
              parameter: [
                { type: 'TEMPLATE', key: 'arg0', value: '{{_event}}' },
                { type: 'TEMPLATE', key: 'arg1', value: args.event_name },
              ],
            },
          ];
        } else {
          trigger.parameter = [...(trigger.parameter || []), { type: 'TEMPLATE', key: 'eventName', value: args.event_name }];
        }
      }

      const created = await createTrigger(ctx.refreshToken, workspace.path, trigger);
      return respond({
        created: 'trigger',
        container: container.publicId,
        workspace: workspace.name,
        trigger: summariseTrigger(created),
        live: false,
        note: 'Draft only. Publish in the Tag Manager UI to make this live.',
      });
    },
  },

  {
    name: 'gtm_update_trigger',
    title: 'Update a trigger',
    description:
      'Change an existing trigger in a workspace. Only the fields given change; the rest is carried over. Be careful: a trigger is usually shared by several tags, so widening or narrowing its conditions changes all of them. gtm_list_triggers shows which tags each trigger fires.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...containerProp,
        ...workspaceProp,
        name: { type: 'string', description: 'Which trigger to change: current name or numeric ID.' },
        new_name: { type: 'string', description: 'Optional new name.' },
        filter: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Optional replacement conditions.' },
        ...parameterProp,
        notes: { type: 'string', description: 'Optional notes.' },
        ...fingerprintProp,
      },
      required: ['container', 'name'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      requireWrite();
      const { container, workspace } = await resolveTarget(args, ctx);
      const rt = ctx.refreshToken;
      const triggers = await listTriggers(rt, workspace.path);
      const current = findByNameOrId(triggers, args.name, 'triggerId');
      const tags = await listTags(rt, workspace.path);
      const affected = tags.filter((t) => (t.firingTriggerId || []).map(String).includes(String(current.triggerId)));

      const next = { ...current };
      for (const k of ['path', 'fingerprint', 'accountId', 'containerId', 'workspaceId', 'tagManagerUrl']) delete next[k];
      if (args.new_name) next.name = args.new_name;
      if (args.filter) next.filter = args.filter;
      if (args.parameter) next.parameter = args.parameter;
      if (args.notes !== undefined) next.notes = args.notes;

      const updated = await updateTrigger(rt, current.path, next, args.fingerprint);
      return respond({
        updated: 'trigger',
        container: container.publicId,
        workspace: workspace.name,
        now: summariseTrigger(updated),
        alsoAffectsTags: affected.map((t) => t.name),
        live: false,
        note: 'Draft only. Publish in the Tag Manager UI to make this live.',
      });
    },
  },

  {
    name: 'gtm_create_variable',
    title: 'Create a variable',
    description:
      'Create a user-defined variable in a workspace. Common types: "v" (Data Layer Variable, parameter name + dataLayerVersion 2), "c" (Constant, parameter value), "jsm" (Custom JavaScript, parameter javascript), "k" (1st-party Cookie, parameter name), "u" (URL, parameter component), "d" (DOM Element), "smm" (Lookup Table), "remm" (RegEx Table). Draft only until published.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...containerProp,
        ...workspaceProp,
        name: { type: 'string', description: 'Variable name. This is what {{references}} to it will use.' },
        type: { type: 'string', description: 'GTM variable type, e.g. "v" for Data Layer Variable, "c" for Constant, "jsm" for Custom JavaScript.' },
        ...parameterProp,
        notes: { type: 'string', description: 'Optional notes.' },
      },
      required: ['container', 'name', 'type'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      requireWrite();
      const { container, workspace } = await resolveTarget(args, ctx);
      const variable = { name: args.name, type: args.type, parameter: args.parameter || [] };
      if (args.notes) variable.notes = args.notes;
      const created = await createVariable(ctx.refreshToken, workspace.path, variable);
      return respond({
        created: 'variable',
        container: container.publicId,
        workspace: workspace.name,
        variable: summariseVariable(created),
        live: false,
        note: 'Draft only. Publish in the Tag Manager UI to make this live.',
      });
    },
  },

  {
    name: 'gtm_update_variable',
    title: 'Update a variable',
    description:
      'Change an existing user-defined variable in a workspace. Only the fields given change. Renaming a variable does not update the {{references}} to it elsewhere in the container — those will break, so run gtm_search for the old name first.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...containerProp,
        ...workspaceProp,
        name: { type: 'string', description: 'Which variable to change: current name or numeric ID.' },
        new_name: { type: 'string', description: 'Optional new name. Check for existing {{references}} first.' },
        ...parameterProp,
        notes: { type: 'string', description: 'Optional notes.' },
        ...fingerprintProp,
      },
      required: ['container', 'name'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      requireWrite();
      const { container, workspace } = await resolveTarget(args, ctx);
      const rt = ctx.refreshToken;
      const variables = await listVariables(rt, workspace.path);
      const current = findByNameOrId(variables, args.name, 'variableId');

      const next = { ...current };
      for (const k of ['path', 'fingerprint', 'accountId', 'containerId', 'workspaceId', 'tagManagerUrl']) delete next[k];
      if (args.new_name) next.name = args.new_name;
      if (args.parameter) next.parameter = args.parameter;
      if (args.notes !== undefined) next.notes = args.notes;

      const updated = await updateVariable(rt, current.path, next, args.fingerprint);
      const out = {
        updated: 'variable',
        container: container.publicId,
        workspace: workspace.name,
        now: summariseVariable(updated),
        live: false,
        note: 'Draft only. Publish in the Tag Manager UI to make this live.',
      };
      if (args.new_name && args.new_name !== current.name) {
        const [tags, triggers] = await Promise.all([listTags(rt, workspace.path), listTriggers(rt, workspace.path)]);
        const stale = [...tags, ...triggers, ...variables].filter((e) => variableRefs(e).has(current.name));
        if (stale.length) {
          out.warning = `Renamed, but ${stale.length} item(s) still reference {{${current.name}}} and will now resolve to empty: ${stale.map((e) => e.name).join(', ')}`;
        }
      }
      return respond(out);
    },
  },

  {
    name: 'gtm_enable_built_in_variable',
    title: 'Enable a built-in variable',
    description:
      'Enable one of Tag Manager\'s built-in variables in a workspace, such as "clickUrl", "formId", "pagePath", "referrer", "scrollDepthThreshold", "videoStatus". Needed before a trigger or tag can reference it; a {{reference}} to a built-in that is not enabled resolves to empty.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...containerProp,
        ...workspaceProp,
        type: {
          type: 'string',
          description:
            'The built-in variable type, in GTM\'s camelCase naming, e.g. "pagePath", "pageUrl", "referrer", "clickUrl", "clickText", "clickClasses", "formId", "formUrl", "scrollDepthThreshold", "videoStatus", "errorMessage".',
        },
      },
      required: ['container', 'type'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      requireWrite();
      const { container, workspace } = await resolveTarget(args, ctx);
      const res = await enableBuiltInVariable(ctx.refreshToken, workspace.path, args.type);
      const enabled = res.builtInVariable || res;
      return respond({
        enabled: 'builtInVariable',
        container: container.publicId,
        workspace: workspace.name,
        variables: (Array.isArray(enabled) ? enabled : [enabled]).map((v) => ({ name: v.name, type: v.type })),
        live: false,
        note: 'Draft only. Publish in the Tag Manager UI to make this live.',
      });
    },
  },

  {
    name: 'gtm_create_version',
    title: 'Create a container version (snapshot, not published)',
    description:
      'Snapshot the current workspace as a numbered container version. This does NOT publish it: the live site is unaffected, and the version sits in the history ready for someone to publish or compare in the Tag Manager UI. Useful as a restore point before a set of edits, and as the handover step when draft work is finished and ready for a human to review and publish.',
    write: true,
    versions: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...containerProp,
        ...workspaceProp,
        name: { type: 'string', description: 'Version name, e.g. "Pre-migration snapshot 2026-11-26".' },
        notes: { type: 'string', description: 'What changed and why. This is the only record a future reader gets.' },
      },
      required: ['container', 'name'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      requireWrite();
      if (!config.enableVersions) {
        throw new ToolError('Version creation is disabled. Set GTM_ENABLE_VERSIONS=true on the server and reconnect the connector.');
      }
      const { container, workspace } = await resolveTarget(args, ctx);
      const res = await createVersion(ctx.refreshToken, workspace.path, { name: args.name, notes: args.notes });
      const version = res.containerVersion || {};
      return respond({
        created: 'containerVersion',
        container: container.publicId,
        fromWorkspace: workspace.name,
        versionId: version.containerVersionId,
        name: version.name,
        contents: {
          tags: (version.tag || []).length,
          triggers: (version.trigger || []).length,
          variables: (version.variable || []).length,
        },
        compilerError: res.compilerError || undefined,
        syncStatus: res.syncStatus || undefined,
        published: false,
        note: 'Version created but NOT published. The live site is unchanged. Publish it in the Tag Manager UI when ready.',
        tagManagerUrl: version.tagManagerUrl,
      });
    },
  },

  {
    name: 'gtm_delete_item',
    title: 'Delete a tag, trigger or variable',
    description:
      'Delete one tag, trigger or variable from a workspace. There is no undo short of discarding the whole workspace, and deleting a trigger or variable breaks every tag that referenced it. Prefer pausing a tag over deleting it. Disabled unless the server sets GTM_ENABLE_DELETE.',
    write: true,
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        ...containerProp,
        ...workspaceProp,
        kind: { type: 'string', enum: ['tag', 'trigger', 'variable'], description: 'What to delete.' },
        name: { type: 'string', description: 'The item name or numeric ID.' },
      },
      required: ['container', 'kind', 'name'],
      additionalProperties: false,
    },
    async handler(args, ctx) {
      requireWrite();
      if (!config.enableDelete) {
        throw new ToolError(
          'Deleting is disabled on this connector. Set GTM_ENABLE_DELETE=true on the server and reconnect, or pause the tag instead with gtm_update_tag.'
        );
      }
      const { container, workspace } = await resolveTarget(args, ctx);
      const rt = ctx.refreshToken;
      const loaders = {
        tag: [listTags, 'tagId', deleteTag],
        trigger: [listTriggers, 'triggerId', deleteTrigger],
        variable: [listVariables, 'variableId', deleteVariable],
      };
      const [loader, idKey, remover] = loaders[args.kind];
      const list = await loader(rt, workspace.path);
      const item = findByNameOrId(list, args.name, idKey);

      // Say what breaks before breaking it.
      const warnings = [];
      if (args.kind === 'trigger') {
        const tags = await listTags(rt, workspace.path);
        const users = tags.filter((t) =>
          [...(t.firingTriggerId || []), ...(t.blockingTriggerId || [])].map(String).includes(String(item.triggerId))
        );
        if (users.length) warnings.push(`${users.length} tag(s) used this trigger and may now never fire: ${users.map((t) => t.name).join(', ')}`);
      }
      if (args.kind === 'variable') {
        const [tags, triggers] = await Promise.all([listTags(rt, workspace.path), listTriggers(rt, workspace.path)]);
        const users = [...tags, ...triggers].filter((e) => variableRefs(e).has(item.name));
        if (users.length) warnings.push(`${users.length} item(s) reference {{${item.name}}} and will now resolve to empty: ${users.map((e) => e.name).join(', ')}`);
      }

      await remover(rt, item.path);
      return respond({
        deleted: args.kind,
        container: container.publicId,
        workspace: workspace.name,
        name: item.name,
        warnings: warnings.length ? warnings : undefined,
        live: false,
        note: 'Deleted from the draft workspace. The live site keeps the old configuration until a version is published.',
      });
    },
  },
];

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

function countBy(values) {
  const out = {};
  for (const v of values) out[v] = (out[v] || 0) + 1;
  return out;
}

/** Tools available given the configured Google scopes. */
export function availableTools() {
  return TOOLS.filter((t) => (!t.write || config.enableWrite) && (!t.versions || config.enableVersions));
}

/** The tools/list payload. */
export function toolDescriptors() {
  return availableTools().map((t) => ({
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: {
      readOnlyHint: !t.write,
      destructiveHint: Boolean(t.destructive),
      idempotentHint: !t.write,
      openWorldHint: true,
    },
  }));
}

/**
 * Run a tool. Expected failures come back as isError content so the model can
 * read and react to them; only genuine faults throw.
 * @param {string} name
 * @param {object} args
 * @param {{refreshToken: string, email: string}} ctx
 */
export async function callTool(name, args, ctx) {
  const tool = availableTools().find((t) => t.name === name);
  if (!tool) {
    const known = availableTools().map((t) => t.name).join(', ');
    const hidden = TOOLS.find((t) => t.name === name);
    if (hidden) {
      return {
        content: [
          {
            type: 'text',
            text: `"${name}" exists but is disabled on this connector (it needs ${hidden.versions ? 'GTM_ENABLE_VERSIONS' : 'GTM_ENABLE_WRITE'}=true on the server, then a reconnect).`,
          },
        ],
        isError: true,
      };
    }
    return { content: [{ type: 'text', text: `Unknown tool "${name}". Available: ${known}` }], isError: true };
  }
  try {
    const text = await tool.handler(args || {}, ctx);
    return { content: [{ type: 'text', text }] };
  } catch (err) {
    if (err instanceof ToolError) {
      return { content: [{ type: 'text', text: err.message }], isError: true };
    }
    if (err instanceof GoogleApiError) {
      let hint = '';
      // Quota first: Google answers an exhausted Tag Manager quota with 403,
      // which otherwise reads exactly like a permissions problem and sends
      // everyone hunting through container permissions for no reason.
      if (err.isQuota || err.detail?.quota === 'local') {
        return {
          content: [
            {
              type: 'text',
              text: `Tag Manager API quota, not a permissions problem: ${err.message} Google's limit is 25 requests per 100 seconds and 10,000 per day, per Cloud project, and it reports an exceeded quota as a 403. Wait a minute and retry, or ask for fewer things at once — gtm_container_overview and gtm_audit each make several API calls.`,
            },
          ],
          isError: true,
        };
      }
      if (err.status === 403 && /insufficient authentication scopes/i.test(err.message)) {
        // The stored Google grant predates a scope this server now needs.
        hint =
          ' The Google sign-in behind this connection does not cover this operation. Disconnect the connector in Claude and connect it again to re-authorize.';
      } else if (err.status === 403) {
        hint =
          ' This usually means the Google account has no access to that container, the account\'s Tag Manager permission is view-only, or the Tag Manager API is not enabled in the Google Cloud project.';
      } else if (err.status === 404) {
        hint = ' Check the container and workspace with gtm_list_containers and gtm_container_overview.';
      } else if (err.status === 409) {
        hint = ' Something else changed this item first. Re-read it with gtm_get_item and retry with the new fingerprint.';
      } else if (err.status === 429) {
        hint = ' Tag Manager is rate limiting this project; wait about a minute and try again.';
      } else if (err.status === 400) {
        hint =
          ' Tag Manager rejected the request shape. Read an existing item of the same type with gtm_get_item and copy its parameter structure.';
      }
      return { content: [{ type: 'text', text: `Tag Manager error (${err.status}): ${err.message}.${hint}` }], isError: true };
    }
    if (err?.needsReauth) {
      return {
        content: [
          { type: 'text', text: 'Google access was revoked for this connection. Disconnect and reconnect the connector to sign in again.' },
        ],
        isError: true,
      };
    }
    return { content: [{ type: 'text', text: `Tool failed: ${err?.message || String(err)}` }], isError: true };
  }
}

export const _internal = { respond, findByNameOrId, resolveTriggerIds, variableRefs, countBy, TOOLS };
