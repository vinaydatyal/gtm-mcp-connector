# gtm-mcp

A private remote MCP server that connects **Google Tag Manager** to Claude as a custom connector.

Same architecture as the Search Console + GA4 + Ads connector — zero runtime dependencies, a built-in OAuth 2.1 authorization server, sealed stateless tokens — but a separate deployment with its own URL and its own Google scopes. Adding it does not touch the existing connector or force it to re-authorize.

**It cannot publish.** The `tagmanager.publish` scope is never requested, under any configuration. Every edit lands in a draft workspace; making a change live stays a human action in the Tag Manager UI. That is the design, not a setting.

---

## What it gives Claude

**Read (always on, 10 tools)**

| Tool | Purpose |
|------|---------|
| `gtm_list_containers` | Every account and container the Google login can see, with public IDs |
| `gtm_container_overview` | One call for a container's state: workspaces, unpublished changes, live version, environments, GA4 destinations |
| `gtm_list_tags` | Tags with readable types, firing triggers, measurement IDs; filter by type, name or paused |
| `gtm_list_triggers` | Triggers with conditions, which tags they fire, and which are unused |
| `gtm_list_variables` | Variables with what each reads, unreferenced ones, and broken `{{references}}` |
| `gtm_get_item` | One tag, trigger, variable, template or client in full, with its fingerprint |
| `gtm_search` | Any string anywhere in any tag, trigger or variable |
| `gtm_audit` | Configuration faults, graded by severity |
| `gtm_list_versions` | Version history and which version is live |
| `gtm_workspace_changes` | Exactly what a workspace changes relative to live |

**Write (`GTM_ENABLE_WRITE=true`, 8 more)**

`gtm_create_workspace`, `gtm_create_tag`, `gtm_update_tag` (including pause/resume), `gtm_create_trigger`, `gtm_update_trigger`, `gtm_create_variable`, `gtm_update_variable`, `gtm_enable_built_in_variable`.

**Optional extras**

`gtm_create_version` (`GTM_ENABLE_VERSIONS=true`) — snapshots a workspace as a numbered version without publishing it. `gtm_delete_item` (`GTM_ENABLE_DELETE=true`) — deletes a tag, trigger or variable from a workspace, and reports what it broke.

### What the audit checks

Tags with no firing trigger · more than one active GA4 configuration tag (the usual cause of doubled GA4 traffic) · several different measurement IDs · legacy Universal Analytics and Floodlight tags · paused tags · custom HTML tags, flagging those on All Pages · `{{variable}}` references that resolve to nothing · variables and triggers nothing uses · duplicate tag names · inconsistent consent settings · unpublished changes and merge conflicts.

---

## Setup

### 1. Google Cloud

Use the **same Google Cloud project** as the Search Console connector.

1. Enable the **Tag Manager API** (`tagmanager.googleapis.com`).
2. Create a new OAuth 2.0 Client ID of type **Web application** — a separate one from the GSC connector's, so the two deployments have independent redirect URIs.
3. Add the authorized redirect URI:
   ```
   https://YOUR-DEPLOY-URL/oauth/google/callback
   ```
4. On the OAuth consent screen, add the scopes this server uses: `tagmanager.readonly`, and `tagmanager.edit.containers` plus `tagmanager.edit.containerversions` if you intend to enable writes.

The Google account that signs in needs the matching Tag Manager permission on each container — **View** to read, **Edit** to write. Container-level permission in Tag Manager is what actually governs access; the scope only says what the token is allowed to attempt.

### 2. Environment

Copy `.env.example` and fill it in. Generate the secret with `npm run secret`.

| Variable | Required | Notes |
|---|---|---|
| `BASE_URL` | yes | Public https origin, no trailing slash. This is the OAuth issuer |
| `SERVER_SECRET` | yes | 32+ chars from `npm run secret`. Changing it invalidates every connection |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | yes | From step 1 |
| `ALLOWED_EMAILS` | yes | Comma-separated. The only thing stopping a stranger connecting this to their own Claude |
| `GTM_ENABLE_WRITE` | no | Default `false` |
| `GTM_ENABLE_VERSIONS` | no | Default `false`. Requires write |
| `GTM_ENABLE_DELETE` | no | Default `false`. Requires write |
| `GTM_ACCOUNT_ID` | no | Narrow discovery to one Tag Manager account |
| `GTM_DISCOVERY_TTL` | no | Seconds the account/container map is cached. Default 600 |
| `GTM_MAX_REQUESTS_PER_100S` | no | Client-side pacing. Default 25, which is Google's per-project limit. Raise only if granted more quota; `0` disables pacing |
| `GTM_QUOTA_BACKOFF_MS` | no | Wait before the single retry after a quota error. Default 5000 |
| `LOG_LEVEL` | no | `debug` for first-connect troubleshooting |
| `STATE_DIR` | no | Persists rotated-token state across restarts |

### 3. Deploy

**Vercel** (what the GSC connector runs on)

1. Push this repo to GitHub, then import it at <https://vercel.com/new>
2. Framework: `Other`. Build command: blank. Start command: `node server.js`
3. Add the environment variables, including `BASE_URL` set to the Vercel URL
4. Deploy

`server.js` exports the handler as a default export when `process.env.VERCEL` is set and calls `listen()` otherwise, so the same file works on Vercel, Fly, Docker and locally. A successful Vercel build does not prove the server boots — check `/healthz` returns JSON before connecting.

**Fly** — `fly launch --no-deploy`, set secrets with `fly secrets set`, then `fly deploy`. `fly.toml` is included.

**Docker** — `docker build -t gtm-mcp . && docker run -p 8080:8080 --env-file .env gtm-mcp`

### 4. Connect to Claude

1. Settings → Connectors → **Add custom connector**
2. URL: your deploy URL + `/mcp`
3. Leave client ID and secret blank — the server registers Claude automatically
4. Sign in with Google and grant the Tag Manager scopes
5. Enable it per conversation from the **+** menu

Claude Code: `claude mcp add --transport http gtm https://YOUR-DEPLOY-URL/mcp`

---

## How it sits alongside the other connectors

| | Connector | Answers |
|---|---|---|
| GSC + GA4 + Ads | `claude-custom-gsc-ga-mcp` | How people found the site, what they did, what keywords are worth chasing |
| GMB | `claude-custom-gmb-connector` | Local presence |
| **GTM** | this one | **What is installed on the site, and whether it is firing on the right conditions** |

The combination that earns its keep: GA4 numbers look wrong → `gtm_audit` finds two active GA4 configuration tags → that explains the doubling, with the tag names to fix. Or: a site migration is coming → `gtm_search` for the old domain returns every tag, trigger and variable that hardcodes it, before anything breaks.

Tag Manager reports configuration, not behaviour. It cannot confirm a tag actually fired or that GA4 received anything — that needs Preview mode. The server's instructions tell Claude to say so rather than infer it.

---

## Quota — read this before adding it to many client conversations

The Tag Manager API is far tighter than Search Console or Analytics:

- **25 requests per 100 seconds**, per *Cloud project* (Google states it as 0.25 QPS over a sliding 100-second window)
- **10,000 requests per project per day**, resetting at midnight Pacific
- Both are per project. Raising the per-user limit in the API Console does **not** lift the QPS cap
- An exceeded quota comes back as **HTTP 403**, not 429 — indistinguishable from a permissions failure unless you read the message

Two things in this server account for that:

1. **It paces itself.** A sliding-window limiter holds requests to `GTM_MAX_REQUESTS_PER_100S` (default 25) and waits rather than firing into a 403. If the wait would exceed 20s it gives up with a message naming the quota, so a tool call never hangs indefinitely.
2. **It names quota as quota.** A quota 403 is reported as a quota problem with the real limits, not as "the account has no access to that container". Without this the obvious next move is to go auditing container permissions that were never the problem.

Budget roughly: `gtm_list_containers` 2 requests (then cached), `gtm_list_tags` 4, `gtm_audit` and `gtm_container_overview` 6–8. So about three audits per 100 seconds. That is fine for working through one client's container and too slow for sweeping twenty in a loop. If you want the latter, request more quota in the API Console (Edit Quotas) and raise `GTM_MAX_REQUESTS_PER_100S` to match.

Because the quota is per Cloud project, this connector's requests do **not** compete with the Search Console, Analytics or Ads quotas even though it shares the project — those are separate APIs with separate limits.

---

## Troubleshooting

**`403 insufficient authentication scopes`** — the stored Google grant predates a scope the server now needs. This happens after turning on `GTM_ENABLE_WRITE`. Fix: Settings → Connectors → remove the connector entirely, wait a few seconds, add it again from the URL, and grant the new scopes. Disconnect-and-reconnect is not always enough; removing and re-adding forces a fresh fetch of the server's scope list.

**`403` on a container that exists** — two quite different causes, and the tool output says which. If it mentions quota, it is the 25-per-100-seconds limit: wait a minute. Otherwise the Google account's Tag Manager permission on that container is probably View-only, or the container belongs to an account the login cannot see. `gtm_list_containers` shows what it can actually reach.

**"Held back locally to stay inside the Tag Manager API quota"** — the client-side limiter, not Google. Several tool calls landed inside the same 100-second window. Wait a minute, or ask for one thing at a time.

**`400 Bad Request` on a write** — Tag Manager rejected the parameter shape. Read an existing item of the same type with `gtm_get_item` and copy its `parameter` array structure; GTM's format is strict and not guessable.

**`409 Conflict` on an update** — something else changed the item first. Re-read it and retry with the new fingerprint.

**Tool count looks wrong** — `/healthz` reports the live tool count and which capabilities are on. If it disagrees with what Claude shows, Claude is holding a cached connector definition: remove and re-add it.

**500 on first connect** — a config problem. The server validates everything at boot and exits with a readable list; set `LOG_LEVEL=debug` and read the deployment logs.

---

## Tests

```bash
npm test
```

Starts a stub that impersonates Google's OAuth endpoints and the Tag Manager API, runs the real server against it, and walks the whole lifecycle: discovery, registration, PKCE authorization, code replay rejection, email allowlist enforcement, every tool, container and workspace resolution including the ambiguous cases, each audit finding against a fixture container built to contain all of them, write-path trigger-name resolution, field preservation on update, capability gating, and that no publish tool exists, plus that a quota 403 is reported as quota rather than as a permissions failure. 111 checks, no network access needed.

## Security notes

- The server holds no database. Claude's tokens are AES-256-GCM sealed blobs carrying the Google refresh token; the server can validate one without storing it. Only spent authorization codes and rotated refresh tokens are kept, in memory or in `STATE_DIR`.
- Dynamic client registration is open, as the MCP spec requires, so `ALLOWED_EMAILS` is the real access control. Keep it tight.
- Redirect URIs are matched against a fixed policy, not just what a client registered, so this server cannot be used as an open redirect to launder an authorization code.
- The HKDF salt differs from the GSC connector's, so tokens from one are not valid at the other even with the same `SERVER_SECRET`.
- Scopes never requested: `tagmanager.publish`, `tagmanager.delete.containers`, `tagmanager.manage.accounts`, `tagmanager.manage.users`. Nothing this connector does can publish to a live site, delete a container, or change who has access.
