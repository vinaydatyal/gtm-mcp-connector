/**
 * MCP over Streamable HTTP.
 *
 * This server is stateless: it issues no session id and keeps no per-client
 * state, so every POST is answered with a single JSON response rather than an
 * SSE stream. That is explicitly allowed by the transport, and it means the
 * server can be restarted or run behind several instances without dropping a
 * connection.
 */

import { config } from './config.js';
import { callTool, toolDescriptors } from './tools.js';
import { log, sendJson, sendNoContent } from './util.js';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const PARSE_ERROR = -32700;

function result(id, value) {
  return { jsonrpc: '2.0', id, result: value };
}

function error(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id, error: err };
}

const READ_INSTRUCTIONS = `Google Tag Manager — what is installed on a site and under what conditions it fires.

How the pieces fit together:
- A **container** (GTM-XXXXXXX) holds everything for one site or app. One Google account often has many, one per client.
- A **workspace** is a draft of a container. Edits land in a workspace and change nothing on the live site until a version built from it is published.
- A **version** is a numbered snapshot. Exactly one version is live at a time; that live version, not the workspace, is what visitors load.
- A **tag** does something (sends a GA4 event, fires a conversion, injects HTML). A **trigger** decides when. A **variable** supplies values, referenced as {{Variable Name}}.

So "is this tracking set up?" is really two questions: what the workspace says, and what is actually published. gtm_container_overview answers both and is the right first call on any container.

Working practice that avoids wrong answers:
- Containers are addressed by numeric IDs internally, but every tool accepts a public ID (GTM-ABC1234) or the container's name. Call gtm_list_containers when the container is not already known, and prefer the public ID afterwards — container names repeat across clients.
- A tag with no firing trigger never runs. A {{reference}} to a variable that does not exist resolves silently to empty, it does not error. gtm_audit finds both, along with duplicate GA4 configuration tags, which is the usual cause of doubled traffic in GA4.
- For migration and cleanup work, gtm_search is the tool that saves hours: it matches a string anywhere in any tag, trigger or variable, so every reference to an old measurement ID, property or domain surfaces in one call.
- List tools return summaries, deliberately. When the actual configuration of one tag matters, use gtm_get_item.
- Tag Manager tells you what is configured, not whether it works. It cannot confirm a tag fired, that GA4 received anything, or that a dataLayer push happens on the page. Say so rather than inferring it — confirming live firing needs Preview mode or GTM's debug view.`;

const WRITE_INSTRUCTIONS = `

Editing is enabled, with one hard limit: this connector cannot publish. Every write lands in a draft workspace; the live site is untouched until a human publishes a version in the Tag Manager UI. Say that plainly when reporting an edit, because "I added the tag" sounds like it is live and it is not.

Before editing someone's container:
- Read first. gtm_get_item on an existing tag of the same type shows the exact parameter shape to copy; the GTM parameter format is unforgiving and guessing it produces a 400.
- Work in a dedicated workspace (gtm_create_workspace) for anything beyond a one-line fix, so the work can be reviewed or discarded as a unit and does not mix with whatever is already in the Default Workspace.
- Pause rather than delete. gtm_update_tag with paused:true is reversible and keeps the configuration; deleting is not undoable within a workspace.
- Triggers and variables are shared. Changing one trigger changes every tag that uses it, and renaming a variable breaks every {{reference}} to it — gtm_list_triggers and gtm_search show what else is affected, and the write tools report it after the fact.
- Finish by saying what is in the workspace and that it needs publishing, not by implying the change took effect.`;

let INSTRUCTIONS = READ_INSTRUCTIONS;
if (config.enableWrite) INSTRUCTIONS += WRITE_INSTRUCTIONS;

/**
 * Handle one JSON-RPC message.
 * @param {any} msg
 * @param {{refreshToken: string, email: string}} ctx
 * @returns {Promise<object|null>} null for notifications
 */
async function dispatch(msg, ctx) {
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
    return error(null, INVALID_REQUEST, 'message must be a JSON-RPC object');
  }
  if (msg.jsonrpc !== '2.0') {
    return error(msg.id ?? null, INVALID_REQUEST, 'jsonrpc must be "2.0"');
  }

  const { method, params, id } = msg;
  const isNotification = id === undefined || id === null;

  // Responses to requests this server never sends: acknowledge and move on.
  if (method === undefined) return null;

  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
      log('info', 'client initialized', {
        email: ctx.email,
        client: params?.clientInfo?.name,
        clientVersion: params?.clientInfo?.version,
        protocolVersion,
      });
      return result(id, {
        protocolVersion,
        capabilities: {
          // listChanged is false: the tool set is fixed for the life of a
          // connection, so there is nothing to notify about.
          tools: { listChanged: false },
        },
        serverInfo: {
          name: config.serverName,
          title: 'Google Tag Manager',
          version: config.version,
        },
        instructions: INSTRUCTIONS,
      });
    }

    case 'notifications/initialized':
    case 'notifications/cancelled':
    case 'notifications/progress':
      return null;

    case 'ping':
      return result(id, {});

    case 'tools/list':
      return result(id, { tools: toolDescriptors() });

    case 'tools/call': {
      const name = params?.name;
      if (typeof name !== 'string') {
        return error(id, INVALID_PARAMS, 'params.name is required');
      }
      const started = Date.now();
      const out = await callTool(name, params.arguments || {}, ctx);
      log('info', 'tool called', { tool: name, ms: Date.now() - started, isError: Boolean(out.isError) });
      return result(id, out);
    }

    // Declared capabilities do not include these, but a client may probe.
    case 'resources/list':
      return result(id, { resources: [] });
    case 'prompts/list':
      return result(id, { prompts: [] });

    default:
      if (isNotification) return null;
      return error(id, METHOD_NOT_FOUND, `method not found: ${method}`);
  }
}

/**
 * Handle a POST to the MCP endpoint.
 * @param {string} raw request body
 * @param {import('node:http').ServerResponse} res
 * @param {{refreshToken: string, email: string}} ctx
 */
export async function handleMcpPost(raw, res, ctx) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return sendJson(res, 400, error(null, PARSE_ERROR, 'request body is not valid JSON'));
  }

  const batch = Array.isArray(parsed);
  const messages = batch ? parsed : [parsed];
  if (batch && messages.length === 0) {
    return sendJson(res, 400, error(null, INVALID_REQUEST, 'batch must not be empty'));
  }

  const responses = [];
  for (const msg of messages) {
    try {
      const out = await dispatch(msg, ctx);
      if (out) responses.push(out);
    } catch (err) {
      log('error', 'dispatch failed', { error: String(err?.stack || err) });
      const id = msg && typeof msg === 'object' ? msg.id ?? null : null;
      if (id !== null) responses.push(error(id, INTERNAL_ERROR, 'internal error'));
    }
  }

  // Nothing to say: the payload was all notifications or responses.
  if (responses.length === 0) return sendNoContent(res, 202);

  return sendJson(res, 200, batch ? responses : responses[0], {
    'MCP-Protocol-Version': LATEST_PROTOCOL_VERSION,
  });
}

export const _internal = { dispatch, SUPPORTED_PROTOCOL_VERSIONS, INSTRUCTIONS };
