# gtasks-mcp

A small Google Tasks server for personal use. Built for a single user. Exposes the same data two ways:

- **MCP server over Streamable HTTP** at `/mcp` — for claude.ai and Claude Code as a remote MCP server.
- **HTTP REST API** — for `curl` / scripts.

Scope: `https://www.googleapis.com/auth/tasks`. The server can read and modify your tasks and lists. Over MCP, every write tool is annotated `destructiveHint: true` and its description tells the model to call it only when you explicitly ask.

## Authentication model

1. **Google OAuth** — you do this **once** in the browser. The resulting refresh token is stored in `./tokens.json` (gitignored) and the server silently refreshes access tokens forever afterwards.
2. **Access to the server** — the server itself has no auth. In production it runs behind a reverse proxy that is the gate (see [Deployment](#deployment)). Don't expose it directly.

A third, legacy credential still exists: the `API_KEY` in `./.env`, used only by the old secret-path SSE endpoint. See [Removing the legacy secret path](#removing-the-legacy-secret-path).

## One-time setup

### 1. Install

```sh
bun install
```

### 2. Create an OAuth client in Google Cloud Console

1. Go to https://console.cloud.google.com/, create (or pick) a project.
2. **APIs & Services → Library** → enable **Google Tasks API**.
3. **APIs & Services → OAuth consent screen** → set up an *External* app, add yourself as a test user.
4. **APIs & Services → Credentials → Create credentials → OAuth client ID** → type **Web application**. Add this Authorized redirect URI:

   ```
   http://localhost:8787/auth/callback
   ```
5. Copy `client_id` and `client_secret`.

### 3. Configure `.env`

```sh
cp .env.example .env
# edit .env, fill in GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET
```

### 4. Start the server

```sh
bun run dev
```

The MCP endpoint is `http://localhost:8787/mcp`.

### 5. Authorize with Google (one time)

Open http://localhost:8787/auth/start in your browser, complete the consent screen ("Create, edit, organize, and delete all your tasks"). You should see *✓ Authenticated*. A `tokens.json` file appears in the project directory; don't commit it.

That's it — from here on, the server self-refreshes its Google access token.

## Using the REST API

```sh
# Grouped JSON: one entry per task list, tasks nested by parent
curl http://localhost:8787/tasks | jq

# Same thing rendered as markdown
curl 'http://localhost:8787/tasks?format=markdown'

# Include completed tasks
curl 'http://localhost:8787/tasks?include_completed=true' | jq

# Just the task-list metadata
curl http://localhost:8787/lists | jq
```

Against the deployed server, send an mcp-auth token: `curl -H "Authorization: Bearer <token>" https://gtasks.eliasf.se/lists`.

### Response shape

```jsonc
{
  "fetchedAt": "2026-05-14T12:34:56.000Z",
  "lists": [
    {
      "id": "MDQzNTYy...",
      "title": "My Tasks",
      "updated": "2026-05-14T11:00:00.000Z",
      "tasks": [
        {
          "id": "...", "title": "Buy groceries", "due": "2026-05-15", "status": "needsAction", "position": "...",
          "children": [
            { "id": "...", "title": "Milk", "status": "needsAction", "position": "...", "children": [] }
          ]
        }
      ]
    }
  ]
}
```

## Using the MCP server

The endpoint is `/mcp` (Streamable HTTP, stateless). The deployed one is `https://gtasks.eliasf.se/mcp`: in claude.ai and Claude Code it comes as the `google-tasks` plugin of the `elias` marketplace. Locally:

```sh
claude mcp add --transport http gtasks http://localhost:8787/mcp
```

Read-only tools (`readOnlyHint: true`):

- `list_tasks` — `{ include_completed?, include_assigned? }`. Every task in every list, grouped (markdown + JSON).
- `list_task_lists` — just the list metadata.
- `get_tasks_in_list` — `{ list_id, ...filters }`.
- `get_task` — `{ list_id, task_id }`.
- `search_tasks` — `{ query?, ...filters }`. Text match on title/notes across all lists.

Filters (all optional): `include_completed`, `include_assigned` (tasks assigned from Docs/Chat), `include_deleted`, `due_min`/`due_max`, `completed_min`/`completed_max` (imply `include_completed`), `updated_min`. Each task includes its `webViewLink` and `updated` time.

Write tools (`destructiveHint: true`, only used when you ask):

- `add_task` — `{ list_id, title, notes?, due?, parent?, previous? }`. Creates a task at the top of the list (or a subtask of `parent`).
- `update_task` — `{ list_id, task_id, title?, notes?, due?, status? }`. Patches the given fields; `""` clears notes/due.
- `complete_task` — `{ list_id, task_id }`.
- `delete_task` — `{ list_id, task_id }`.
- `restore_task` — `{ list_id, task_id }`. Undeletes a task (find it with `include_deleted`).
- `move_task` — `{ list_id, task_id, parent?, previous?, destination_list_id? }`.
- `clear_completed_tasks` — `{ list_id }`. Hides all completed tasks in the list.
- `create_task_list` — `{ title }`.
- `rename_task_list` — `{ list_id, title }`.
- `delete_task_list` — `{ list_id }`. Deletes the list and all its tasks.

Resources:

- `gtasks://lists`
- `gtasks://lists/{listId}/tasks`

## Backups

The server writes a JSON snapshot of every list and task, including completed, hidden and assigned tasks, to `./backups/` every 24 hours. The first one is written at startup if none is recent enough. Files are named `tasks-<UTC timestamp>.json`, have the same shape as `GET /tasks`, and the newest 30 are kept. Deleted tasks are left out, because Google keeps those and `restore_task` can bring them back. The status page at `/` shows when the last backup was taken.

Configure it in `.env`:

- `BACKUP_INTERVAL_HOURS` (default `24`, `0` disables backups)
- `BACKUP_KEEP` (default `30`)
- `BACKUP_DIR` (default `./backups`)

## Deployment

Runs on elias-pi-01 as the stack `/opt/stacks/gtasks-mcp` and redeploys on every push to `main`. Traefik routing lives in the host-only `compose.override.yaml` (gitignored), on `gtasks.eliasf.se`:

| Router           | Matches                                | Gate                                                    |
| ---------------- | -------------------------------------- | ------------------------------------------------------- |
| `gtasks`         | everything else (`/mcp`, REST)         | `mcp-auth@file`: shared OAuth server (`auth.eliasf.se`) |
| `gtasks-oauth`   | `/.well-known/oauth-*`                 | none; served by mcp-auth                                |
| `gtasks-private` | `/` and `/auth/*` (Google OAuth flow)  | `tailnet-only@file` (+ split-DNS lines for the host)    |
| `gtasks-legacy`  | `/mcp/<API_KEY>/(sse\|messages)`       | the app's `API_KEY`; temporary, see below               |

mcp-auth accepts claude.ai OAuth tokens and Claude Code device tokens. Uptime Kuma checks `http://gtasks:8787/health` over the docker network.

## Removing the legacy secret path

Until the old claude.ai custom connector ("Google Tasks", URL `https://gtasks.eliasf.se/mcp/<API_KEY>/sse`) is replaced by the `google-tasks` marketplace plugin, that URL keeps working. Once nothing uses it:

1. In `compose.override.yaml` on the pi, delete the four `gtasks-legacy` labels and its line in the header comment, then `docker compose up -d`.
2. In `src/index.ts`, delete `handleLegacySse`, `handleLegacySseMessage`, the `transports` map, the `/mcp/<key>/...` branch in `router`, `unauthorized`, the `SSEServerTransport` import and the `loadOrCreateApiKey()` call in `main`.
3. Delete `src/apikey.ts`, the `API_KEY` lines in `.env.example` and `.env`, and this section and the legacy mentions above.
4. Check that `https://gtasks.eliasf.se/mcp/<old key>/sse` now answers 401 (from mcp-auth), commit and push.

## Files in this repo

| Path             | Tracked? | Purpose                              |
| ---------------- | -------- | ------------------------------------ |
| `src/`           | yes      | Source code                          |
| `.env.example`   | yes      | Template                             |
| `.env`           | **no**   | Your `GOOGLE_*` (+ legacy `API_KEY`) |
| `tokens.json`    | **no**   | Google refresh token (mode 0600)     |
| `backups/`       | **no**   | Daily JSON snapshots of your tasks   |

## Revoking access

To fully disconnect: delete `tokens.json`, then revoke the app at https://myaccount.google.com/permissions. To rotate the legacy API key: delete the `API_KEY=` line from `.env` and restart — a new key is generated and the old secret MCP URL stops working.
