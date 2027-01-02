# Architecture — shellbri

Detailed design reference. Start with `../AGENTS.md`; open this when you need the how and why.

Operational guide for agents working in this repository. Read this first, then
the files relevant to the change. `notes/DEPLOYMENT.md` is the human runbook for
local testing, Cloudflare deployment, and npm publishing; `notes/USAGE.md` has
the detailed usage and local-dev notes.

## What this is

shellbri is a self-hosted remote MCP service on Cloudflare. One MCP URL
(`https://<host>/mcp`) with automatic OAuth discovery and GitHub/Google
sign-in. A local CLI pairs a machine through an 8-character code and keeps an
outbound WebSocket to the Worker; MCP tool calls are relayed to that machine
and executed there. The cloud never runs shell commands itself.

- Repository: `kshg9/shellbri` (public, MIT)
- Live Worker: `https://shellbri.j22.workers.dev` (MCP at `/mcp`)
- npm: `@shellbri/cli` (bin `shellbri`) is the only published package, released
  through the trusted-publishing workflow (SLSA provenance attestations since
  the v0.1.5 workflow release). `@shellbri/protocol` is private and bundled
  into the CLI at build time.
- Workspace root: this directory. `../corpus/` is read-only reference material.

## Current status

- Worker tests: 45 across 7 files. CLI tests: 141 across 13 files.
  `pnpm check` and `pnpm build` are green.
- Implemented: OAuth 2.1 provider (DCR + CIMD), consent page, GitHub/Google
  sign-in, console sessions, invite-only account gating
  (`INVITE_ONLY`/`MAX_USERS`/`ADMIN_GITHUB_ID`, `/admin/invites`),
  device pairing with browser-binding nonce, `DeviceSession` Durable Object
  (WebSocket hibernation), CLI
  `connect`/`daemon`/`status`/`logout`, inline audit TUI and JSONL audit log,
  SolidJS 2 + Tailwind console, and the tool set listed below.
- GitHub sign-in is verified end to end. Google sign-in is implemented but not
  configured (no Google credentials in `.dev.vars`).
- Trusted publishing is live: tags `v0.1.1`–`v0.1.7` were published by the
  Publish workflow and `@shellbri/cli@0.1.7` carries SLSA provenance
  attestations. See `notes/DEPLOYMENT.md` §4.3–4.4.
- `/device/start` is rate-limited (Cloudflare `DEVICE_START_LIMITER`, 10/min
  per IP). Not built yet: codemode (QuickJS sandbox), PATs for OAuth-less
  clients, rate limiting for `/device/poll` and approvals, chunked WebSocket
  envelopes, usage dashboard, OS service install helpers, PTY support, account
  linking across providers.

## Commands

Run from the repository root unless noted. On NixOS run commands through the
dev shell (`nix develop -c <command>`); whether Miniflare's vendored `workerd`
binary can spawn depends on the environment (nix-ld or a jail exception), not
on this repo.

```sh
pnpm install
pnpm check          # typecheck + tests for all workspaces
pnpm test               # tests only
pnpm run typecheck
pnpm run build          # protocol, cli, web (worker has no build script)
pnpm run dev            # worker dev; predev builds protocol + web
pnpm run deploy         # wrangler deploy; predeploy builds protocol + web
```

Local Worker development:

```sh
cd packages/worker
pnpm exec wrangler d1 migrations apply shellbri --local
pnpm exec wrangler dev --var MCP_RESOURCE:http://localhost:8787/mcp
```

`wrangler.jsonc` currently points `MCP_RESOURCE` at the production origin, so
the `--var` override is required for local dev. Use `http://localhost:8787`,
not `127.0.0.1`, and register OAuth callbacks for that origin.

Single test file:

```sh
pnpm --filter @shellbri/cli test test/config.test.ts
pnpm --filter @shellbri/worker test test/device.test.ts
```

Package inspection and release:

```sh
pnpm --filter @shellbri/cli pack --dry-run

# release: bump the CLI version (commits + creates the vX.Y.Z tag), then push
# the commit and tag. Pushing the tag triggers the Publish workflow, which
# publishes @shellbri/cli and creates the GitHub Release with git-cliff notes
# from cliff.toml (see notes/DEPLOYMENT.md §4.4). Use minor/major instead of
# patch as needed.
pnpm -C packages/cli version patch -m "chore(cli): bump version to %s"
git push --follow-tags
```

Regenerate Worker binding types after changing `wrangler.jsonc`:

```sh
cd packages/worker
pnpm exec wrangler types --include-runtime=false src/env.d.ts
```

## Repository map

```text
packages/
  protocol/src/index.ts     Shared zod schemas, tool input schemas, WS message
                            schemas, close codes, PROTOCOL_VERSION, helpers.
                            Private workspace package bundled into the CLI.
  worker/
    src/index.ts            Worker entry: origin guard, OAuthProvider config,
                            MCP server factory, all MCP tool registrations,
                            device resolution.
    src/router.ts           All routes except /mcp and OAuth provider routes.
    src/api.ts              Console JSON API and consent API.
    src/admin.ts            Admin-only invite/user management API (ADMIN_GITHUB_ID).
    src/invites.ts          Invite tokens, MAX_USERS cap, admin identity checks.
    src/auth.ts             /auth/:provider/callback for MCP consent.
    src/login.ts            Console login start/callback.
    src/providers.ts        GitHub/Google OAuth URLs, token exchange, profiles.
    src/session.ts          Console session cookie + D1 session rows.
    src/users.ts            Upsert user by provider id; invite-gated registration.
    src/devices.ts          Pairing endpoints, device auth, revoke, list.
    src/device-session.ts   DeviceSession Durable Object (WS, heartbeat, calls).
    src/device-runtime.ts   DO stub helpers used by Worker routes/tools.
    src/cookies.ts, crypto.ts, html.ts   Small shared helpers.
    src/env.d.ts            Generated by wrangler types (currently stale literal).
    src/secrets.d.ts, oauth-env.d.ts     Manual Env augmentations.
    migrations/*.sql        D1 schema.
    test/*.test.ts          Miniflare/Workers tests.
    vitest.config.ts        Miniflare bindings, including test MCP_RESOURCE.
    wrangler.jsonc          Worker config, bindings, production MCP_RESOURCE.
  cli/
    src/index.ts            CLI arg parsing, connect/daemon/logout/status,
                            TUI/plain/read-only mode selection, --shell-wrapper.
    src/api.ts              Pairing HTTP client, PKCE, origin normalization.
    src/config.ts           device.json credential store (0600, atomic).
    src/events.ts           Typed daemon event bus and tool-call summaries.
    src/audit.ts            JSONL audit log at <config-dir>/audit.jsonl, secret
                            redaction, and per-portal history reader.
    src/busy.ts             In-memory per-portal busy sign (start_work/finish_work).
    src/tui.ts              Inline pi-tui audit TUI and plain logger.
    src/daemon.ts           WebSocket daemon, reconnect, pause gate, tool
                            dispatch, cancellation.
    src/exec.ts             exec tool (delegates to process sessions).
    src/process-sessions.ts Process sessions, spool files, signals, cursors.
    src/fs-tools.ts         read/attach_file/write/edit/ls, workspace confinement, diffs.
    src/search-sessions.ts  find/grep via fd/rg, paging sessions.
    src/truncate.ts         Shared truncation contract and notices.
    src/policy.ts           Read-only flag, blocked paths/commands, get_config.
    src/workspace.ts        Workspace root and cwd resolution.
    test/*.test.ts          Node tests with temp dirs and local WS servers.
  web/
    src/App.tsx             Path-based page switch (no router library);
                            frameless canvas shell for /login, /device,
                            /authorize, /invite-required; NotFound fallback.
    src/api.ts              fetch wrapper, ApiError, formatting helpers.
    src/lib/                Shared helpers: craft tokens/reduced motion,
                            clipboard feedback, status tone classes.
    src/components/         AppShell, AuthFrame, Logo, Icon, Button, Card,
                            Alert, CodeField, StatusPill, PageHeader, Spinner,
                            StatusBanner, InviteRequired (+InviteGate),
                            RelayVisualizer, RollingNumber.
    src/pages/              Landing, Login, Console, DeviceVerify, Consent,
                            InviteRequiredPage, AdminInvites.
    src/styles.css          Tailwind v4 theme with monochrome Stitch tokens,
                            Commissioner/Red Hat Mono fonts, graphite controls.
    public/icon.svg/.png    shellbri logo mark (served for MCP icons too).
    vite.config.ts          Builds to packages/web/dist.
cliff.toml                  git-cliff changelog config for GitHub Release notes.
.github/workflows/          ci.yml (check/build/pack), publish.yml (tag -> OIDC + release).
notes/DEPLOYMENT.md         Step-by-step deploy/publish runbook.
notes/USAGE.md              Detailed local-dev, pairing, tools, providers notes.
notes/TODO.md               Open tasks for future slices.
README.md                   Short overview and quick start.
```

## Architecture as built

### Request flow

1. `packages/worker/src/index.ts` `fetch` checks that the request origin
   equals the origin of `env.MCP_RESOURCE`. Mismatch returns a plain-text 500
   explaining the fix. This guard runs for every route.
2. Requests go to `OAuthProvider`:
   - `/mcp` is the protected API route. `apiHandler` builds `AuthInfo` from
     the verified token and decrypted grant props (`extra.user`), then calls
     the stateless `createMcpHandler(createServer)`.
   - `/oauth/register`, `/oauth/token`, `/.well-known/*` are provider routes.
     The bare `/.well-known/oauth-protected-resource` path is answered before
     the provider by the Worker entrypoint (`handleProtectedResourceWellKnown`)
     because some MCP clients probe it; the provider owns the canonical
     `/.well-known/oauth-protected-resource/mcp`.
   - Everything else goes to `defaultHandler` → `handleDefaultRequest` in
     `router.ts`. Unmatched `/.well-known/*` paths 404 as plain text so
     discovery clients never see the SPA.
3. `router.ts` handles `/api/*` (console, consent, admin), `/invite/:token`
   (redirect to `/login?invite=...`), `/login/:provider`,
   `/auth/:provider/callback`, `/device/start|poll|revoke|ws`, then falls back
   to `env.ASSETS.fetch` for the SolidJS SPA (`packages/web/dist`, SPA
   fallback). `run_worker_first` is an array of route prefixes
   (`/mcp*`, `/oauth/*`, `/.well-known/*`, `/api/*`, `/login/*`, `/auth/*`,
   `/invite/*`, `/device/*`): static assets bypass the Worker entirely and are
   served with `public/_headers` rules, everything else hits the Worker.

### Auth and identity

- `OAuthProvider` is both authorization server and resource server.
  `resourceMetadata.resource` is `env.MCP_RESOURCE`; DCR and CIMD are enabled
  (`clientIdMetadataDocumentEnabled: true`, compatibility flag
  `global_fetch_strictly_public`).
- The consent page is the SolidJS `/authorize` route. `/api/authorize` GET
  calls `parseAuthRequest`, `describeConsent`, `beginConsent`; POST calls
  `approveConsent`/`denyConsent`, `completeAuthorization`, or `beginUpstream`.
  Never hand-roll OAuth state, redirect validation, or consent secrets.
- Upstream sign-in is GitHub or Google (`providers.ts`). The same callback
  `/auth/:provider/callback` serves MCP consent and console login; a matching
  `shellbri_login_state` cookie identifies the console flow (`login.ts`).
- Console sessions use the `shellbri_session` cookie; only its SHA-256 is
  stored in `console_sessions` (30-day TTL). `getSessionUser` joins to `users`.
- The grant props stored encrypted by the provider are
  `{ id, login, email, provider }` (`userProps` in `auth.ts`). MCP tools read
  them from `authInfo.extra.user`.
- Invite-only gating (`invites.ts`): when `INVITE_ONLY === "true"`, a new
  account must present an unused invite token (from `/invite/<token>` or
  `?invite=` on `/login`); registration failure redirects to
  `/invite-required?reason=...`. `claimInviteForNewUser` atomically increments
  `uses` and clears the raw token once `max_uses` is reached; `MAX_USERS`
  caps total accounts and admins bypass the invite check. Existing users
  always log in normally.
- Admin = the instance owner: `isAdminIdentity` requires the GitHub provider
  and `github_id === ADMIN_GITHUB_ID` (fallback `ADMIN_GITHUB_LOGIN`);
  `ADMIN_GITHUB_ID` is the durable knob because logins can change. Admin APIs
  in `admin.ts` list/create/revoke invites and delete users (`/api/admin/*`);
  deleting a user removes their D1 row and revokes their devices, and the
  `/mcp` apiHandler re-checks `userExists` on every call so deleted users'
  tokens get 401 `invalid_token` ("Account access has been revoked.").
- Server metadata (`createServer`): name/title/version, description,
  websiteUrl, same-origin icons, `cacheHints` for `server/discover` and
  `tools/list` (60s, public scope), and `instructions` telling agents to read
  a project's AGENTS.md before working in it. The provider carries
  `requiredScopes: MCP_SCOPES` (`["mcp"]`).
- There is no dev-auth backdoor. Tests insert users/sessions directly into D1.

### Device pairing and credentials

- `POST /device/start` (body: `client_id: "shellbri-cli"`, `name`, `platform`,
  `protocolVersion`, PKCE S256 `code_challenge`) creates a `pairing_codes` row
  and returns `user_code` (`XXXX-XXXX`, alphabet excludes `0/O/1/I`),
  `device_code`, `verification_uri` (`/device?code=...&binding=...`),
  `expires_in` (600s), `interval` (2s). It is rate-limited by the
  `DEVICE_START_LIMITER` binding (simple 10 requests/60s per
  `CF-Connecting-IP`, HTTP 429 `too_many_requests`); `/device/poll` and
  browser approvals are not rate-limited yet. Expired abandoned pairing rows
  are pruned on each `/device/start`; poll deletes expired/denied rows.
  Input validation: name/platform 1–100 chars, `protocolVersion` integer 1–10,
  `code_challenge` base64url 43–128 chars.
- The signed-in user opens `/device`; the SPA calls `GET /api/device` and
  `POST /api/device` (approve/deny). The binding nonce must match the row and
  is never logged.
- `POST /device/poll` with `device_code` + `code_verifier` returns
  `pending` or `approved`. Approval is claimed once via `claimed_at`; the
  device row stores only the SHA-256 of the returned credential.
- CLI writes `device.json` under the platform config dir (`XDG_CONFIG_HOME`,
  macOS Application Support, `%APPDATA%`), directory 0700, file 0600, atomic
  rename. The saved origin is bound to the credential; `logout --url` refuses
  a different origin.
- `GET /device/ws` authenticates `Authorization: Bearer <credential>` in the
  Worker, validates optional `portalId` and `portalName` query params (or
  `X-Shellbri-Portal-*` headers), strips the auth header, sets
  `X-Shellbri-Device-Id` (and portal headers), and forwards to the device's
  single Durable Object `DEVICE_SESSION.idFromName(device.id)`. Nothing about
  portals is stored in D1.
- Revocation: `POST /device/revoke` (CLI), console `/api/devices/:id/revoke`,
  `/api/devices/revoke-all`, or admin user deletion sets `revoked_at` (or
  deletes the user) and calls `revoke()` on the device DO to close every open
  portal and legacy socket with code 4001.

### Device transport

- JSON WebSocket messages validated by zod discriminated unions in
  `packages/protocol`: device→server `hello`, `pong`, `result`; server→device
  `welcome`, `call`, `cancel`, `ping`.
- Close codes: 4001 revoked, 4002 replaced, 4003 protocol error, 4004
  heartbeat timeout.
- `DeviceSession` DO: one per `deviceId`. Each portal WebSocket is accepted
  into the device's DO tagged with `portal:<portalId>` (and older daemons
  without a `portalId` are tagged `legacy`). The portal list is built directly
  from the open WebSockets in the DO, so a portal is listed only while
  connected and disappears when it disconnects. Newest socket wins per portal
  only (old socket for that same folder/portal closed with 4002); other
  portals on the device stay connected. The DO uses the WebSocket Hibernation
  API (`setWebSocketAutoResponse` with a `"ping"`/`"pong"` text pair,
  `acceptWebSocket`, `serializeAttachment`): the CLI daemon sends a plain text
  `ping` every 30s, Cloudflare's edge answers without waking the DO, and a
  10s pong timeout makes the daemon terminate the socket. On wake the
  constructor rebuilds all per-portal and legacy slots from
  `ctx.getWebSockets()` and each socket's serialized attachment. The DO prunes
  sockets whose last auto-response ping is older than 75s
  (`HEARTBEAT_STALE_MS`) whenever `status()`/`callTool()` run; older daemons
  that never ping are left alone. Call limits and queues are per portal: up to
  32 active calls at once plus a 64-call FIFO queue per portal (rejects only
  when both are full for that portal); deadlines start at acceptance with a
  15s queue-wait cap, promoted queued calls forward only their remaining
  budget, per-call timeouts are clamped to 10 minutes, and the call timer
  fires at `deadlineMs + 5s`; pending/queued calls fail only for the portal
  that disconnects or is replaced (and for all portals on revoke);
  `lastSeenAt` is stored in DO storage and written to `devices.last_seen_at`.
  Caller-supplied call ids are rejected if already active/queued;
  `cancelCall(id, reason)` resolves a queued/active call on its owning portal,
  sends `{type: "cancel", id, reason}`, frees the slot immediately, and
  records a short-lived tombstone (max 256, 60s TTL) for cancels that race
  ahead of registration.
- MCP tool handlers check `ctx.mcpReq.signal` before device resolution and
  forward it through `callDeviceTool`: aborting a modern per-request HTTP call
  or a legacy stateless/connection call invokes the DO's `cancelCall` (kept
  alive with `waitUntil`), and the abort listener is removed in `finally`.
- CLI daemon (`daemon.ts`): connects with the bearer header (15s handshake
  timeout, 32 MiB max payload), sends `hello`
  with `capabilities` (all `LOCAL_TOOLS`, or only read/search/process-inspection
  tools under `--read-only`), answers the JSON `ping` with `{type: "pong", id}`
  and sends its own plain-text keepalive `ping` every 30s (10s pong timeout,
  terminate on miss), runs `call` messages, and a wire
  `cancel` invokes `cancelCall(id, reason)` to kill in-flight
  `exec`/`start_process` and tracked process sessions (`callId → sessionId`
  map capped at 200). Reconnects with bounded
  exponential backoff (1s→30s, attempts capped at 6, 0.8–1.2 jitter). 401 and close codes 4001/4002/4003 are
  fatal; heartbeat timeout (4004) and network errors reconnect. Under `--read-only`,
  `exec`, `write`, `edit`, `start_process`, `send_input`, and `stop_process`
  are refused before dispatch with `Tool "<name>" is disabled: daemon is
  running in read-only mode.` and emitted as `blocked`. Per-call `exec`
  `timeoutMs` is also clamped to the wire call's `deadlineMs`.
- No chunking yet: frames are single JSON messages; CLI `maxPayload` is
  32 MiB. Large file/command payloads are bounded by tool schemas and
  truncation, not by a chunked envelope.

### Audit TUI and JSONL log

- `events.ts` defines a typed `DaemonEventBus`: `ws:status` (`connecting`,
  `online`, `reconnecting`, `offline` plus device info), `tool:start`
  (`callId`, `tool`, `summary`, `args`, `startedAt`), `tool:output` (`callId`,
  bounded rolling tail `output`, `totalLines`; throttled ~100ms for active
  `exec` only), `tool:end` (`callId`, `status: ok|error|blocked`, `durationMs`,
  `resultPreview`, optional `diff`, `output`, and explicit `exitCode`/
  `exitLabel` for `exec`), and `daemon:paused`. `DeviceDaemon` emits every event;
  listeners are isolated so UI/audit failures never break the transport. The
  live-output timer is cleared in `handleCall`'s `finally` before `tool:end`,
  and large command `output` keeps the tail (`[truncated]` marker) rather than
  a small head cap so bounded results still reach `TuiSpool` (16 KiB threshold).
- `DeviceDaemon.setPaused`/`togglePaused` gate new calls before dispatch: they
  return `isError: true` with `Daemon paused by user` and stay `blocked`
  without closing the WebSocket. The `--read-only` gate sits directly after
  the pause gate for the blocked tool set and classifies its refusals as
  `blocked` too. `cancelCall(callId, reason?)` aborts an active `exec`
  (SIGTERM, then SIGKILL via `runExec`), aborts/cancels an in-flight
  `start_process` before spawn (or sends SIGTERM to its tracked process
  session), and kills tracked process sessions. `fs-tools.ts` calls
  `FsToolContext.onDiff` for `write`/`edit` so the TUI can show a unified diff
  without changing MCP tool output.
- `audit.ts` subscribes to `tool:start`/`tool:end` and appends one JSONL record
  per completed/blocked/failed call to `<configDir>/audit.jsonl` (`0o600`):
  `timestamp`, `portalId`, `tool`, `summary` (redacted via `redactSecrets`),
  `status`, `durationMs`. It never stores raw args, output, `lockId`, or
  credentials. `readPortalHistory(portalId, limit)` powers the read-only
  `history` tool (default 20, max 100) across daemon restarts.
- `busy.ts` keeps an in-memory per-portal busy sign (`start_work`/`finish_work`):
  refuses `write`/`edit` without matching `lockId` (status `blocked`), prepends
  a warning to `exec`/`start_process`/`send_input`/`stop_process` without
  matching `lockId`, never blocks reads/searches, expires after 10 minutes with
  no call carrying its `lockId` (never while such a call is in flight), and
  never emits `lockId` in errors, events, logs, or history.
- `tui.ts` uses `@earendil-works/pi-tui` `ProcessTerminal` + `TuiMainScreen`
  (inline main-screen renderer, no alt-screen), auto-mounted by `index.ts` when
  stdout/stdin are TTYs and `--plain` is absent, using full terminal height
  (`terminal.rows - 1`). It renders a Pi-style stream of compact cards with a
  cyan gutter + subtle tint for the selection, right-aligned duration/status
  badges (reserved before truncating summaries), `$ command` previews for
  `exec`/`start_process`, `+A / -D` diff summaries and collapsed colored diff
  previews for `edit`/`write`, and amber `BLOCKED` badges. Calls newest-at-bottom
  auto-tail; `Up`/`Down` or `j`/`k` always navigate the stream. `Enter`
  expands/collapses the selected card inline (full command + up to 30 lines of
  output/diff; command cards show the latest lines with an
  `… N earlier lines (z pager)` hint at top, other cards keep the head with a
  remaining-lines hint), `z` opens a read-only pager for the selected card
  (`j`/`k`, `Ctrl+D`/`Ctrl+U`; `Esc`/`z` back). The pager opens command cards at
  the tail, follows live tail output while at the bottom, and holds position
  once scrolled up; a running command reads its bounded live buffer (never the
  process spool), while finished cards load/cache the full `TuiSpool` content
  and invalidate on callId/`tool:end`. Command spool previews keep the tail and
  non-command previews keep the head. `/` runs a live
  filter (`Esc` clears, `Enter` keeps), `p` pauses, `x` kills a selected
  `exec`/`start_process`, and `q`/Ctrl+C restores the terminal, stops the
  daemon, and exits 0. Footer:
  `shown/total · device · status · [↑↓/jk] nav [enter] expand [/] filter
  [p] pause [x] kill [q] quit`; an `expanded` chip appears when all cards are
  expanded and a high-priority `read-only` chip when the daemon runs with
  `--read-only`. Collapsed blocked/error cards show the sanitized result reason
  below the summary. Non-TTY or `--plain` mode uses one-line stdout logs: a
  startup mode line (`read-only mode (blocked: exec, write, edit,
  start_process, send_input, stop_process)` or `read-write mode`), workspace
  roots, and the audit log path, followed by per-call lines that include the
  tool name and append the sanitized reason for blocked/error calls. Daemon
  console/debug logs are suppressed while the TUI owns the terminal.

### MCP tools

`createServer` in `packages/worker/src/index.ts` registers every tool. Worker
tools: `ping`, `list_devices`. All others resolve a device and forward via
`callDeviceTool` to the DO, which sends a `call` to the daemon.

Target resolution (`resolveOnlineTarget`): follow-up calls carrying a
portal-scoped `sessionId` (`p--<deviceId>--<portalId>--<rawId>`) route back to
the originating portal automatically. Otherwise explicit `device` matches
`<deviceId>:<portalId>`, `portalId`, `deviceId`, or portal/device name
(case-insensitive); ambiguous matches always error listing all candidates.
Without `device`, exactly one online portal/device is used; zero or multiple
online targets return an actionable `isError` result listing names/ids. Offline
targets return a "start the daemon" message.

- `exec` — shell command via `exec.ts`/`process-sessions.ts`; `yieldTimeMs`
  (default 10s) returns a `sessionId` if still running; `timeoutMs` kill budget
  (default 30s, max 120s); output spooled to a temp file; the exit/timeout/
  cancel header stays outside the output. Over-budget output keeps both ends:
  first 400 lines/10 KiB and last 1600 lines/40 KiB (20%/80% of the 2000
  lines/50 KiB budget) with a
  `[... N lines omitted; call read_process with sessionId=<id> cursor=<n> to read on ...]`
  marker between and
  `[output truncated; showing first X and last Y of N lines; sessionId=<id>; full log: <path>]`
  at the end. A finished `exec` whose output was truncated is deliberately
  kept as a process session so `read_process` can page the omitted middle; it
  expires with the normal session TTL.
- `start_process`, `read_process`, `send_input`, `stop_process`,
  `list_sessions` — persistent process sessions (`process-sessions.ts`).
  `read_process` uses an opaque cursor; max 32 sessions (oldest finished
  evicted first; clear error when all 32 are running); 2 MiB output cap; spool
  dir `os.tmpdir()/shellbri-sessions`; 60-minute TTL after exit; stop sends
  signal then SIGKILL after 2s grace. `start_process` checks its abort signal
  before spawning and returns `Cancelled: request cancelled.` if cancelled.
- `read`, `attach_file`, `write`, `edit`, `ls` — `fs-tools.ts`. Paths resolve
  against the primary workspace root, realpath-checked to stay inside workspace
  roots; blocked paths (config dir, `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`,
  `~/.password-store`, `~/.config/gcloud`, `~/.config/shellbri`) and any
  `device.json` are refused. `read` accepts either `path` (50 KiB cap) or
  `files: [{path, offset?, limit?}]` — exactly one of the two, 1–20 files,
  shared 100 KiB budget with per-file 50 KiB caps; sections render as
  `==> path <==`, per-file failures stay inline, over-budget files are
  reported as `[skipped: batch output limit reached; read it separately]`, and
  the result is `isError` only when every file failed. `offset` is a 1-based
  line number and the output carries a `next`
  cursor; `write` creates parents, supports `append`, atomic replace preserving
  mode; `edit` takes `edits[]` exact unique non-overlapping replacements
  against the original file and returns a unified diff via `diff`. `write`
  (including append) and `edit` take an in-process per-path mutex keyed by the
  canonical resolved path (covering stat/read previous content/mode through
  rename) so concurrent mutations serialize; reads and exec stay unlocked.
  `attach_file` is the explicit, sparing file tunnel: images/audio become MCP
  image/audio content blocks, PDFs/other binaries become embedded resource
  blobs with a text descriptor (file URI), and small UTF-8 text (<=64 KiB) is
  inline text; total cap is 5 MiB and all workspace/policy checks apply.
- `find`, `grep`, `get_more_results`, `stop_search` — `search-sessions.ts`.
  Requires `fd` and `rg` on the device; missing binaries return actionable
  install instructions. Sessions: max 32, 10-minute TTL, default page 100,
  max 1000, result cap 1000.
- `get_config` — non-secret policy JSON from `policy.ts` (`describePolicy`),
  including `readOnly: true|false`.
- `start_work` / `finish_work` — per-portal in-memory busy sign (`busy.ts`).
  `start_work(note)` returns a `lockId` (or errors with the current note and
  elapsed time); `finish_work(lockId?, force?)` clears it. `write`/`edit` and
  command/process-control tools accept optional `lockId`.
- `history` — read-only tool returning the last 20 (max 100) `audit.jsonl`
  records for the portal plus the current busy note, with secrets redacted and
  no command output. Available in `--read-only` mode.
- Shared truncation contract (`truncate.ts`): 2000 lines / 50 KiB, whichever
  first, whole lines except safe oversized single-line handling, with
  continuation notices (`truncateHead` for read/search; `exec` composes
  `truncateHead` + `truncateTail` for head-and-tail output). Tool errors are
  `isError: true` results with actionable
  text, not protocol errors or stack traces.
- Local policy (`policy.ts`) is defense-in-depth, not a sandbox: default
  blocked command regexes plus `SHELLBRI_BLOCKED_COMMANDS` (one regex per
  line). `exec` runs with the daemon user's permissions. `--read-only` is a
  per-run daemon-level gate (not stored in `device.json`) refusing
  exec/mutating/process-control tools while leaving read, attach_file, ls, find, grep,
  paging/search control, read_process, list_sessions, and get_config available;
  `policy.readOnly` is reported by `get_config`. `status` also prints the audit
  log path.

### Web console

- SolidJS 2 + Tailwind SPA in `packages/web` (built with `@solidjs/vite-plugin`).
  `App.tsx` switches on
  `window.location.pathname`: `/` Landing, `/login` Login, `/console` Console,
  `/device` DeviceVerify, `/authorize` Consent, `/admin/invites` AdminInvites,
  and `/invite-required` InviteRequiredPage; anything else renders NotFound.
  No client router. `/login`,
  `/device`, `/authorize`, and `/invite-required` render frameless on the
  `#09090b` canvas (no navbar, no outer Card); auth pages share `AuthFrame`,
  and invite gating uses the composable `InviteGate`/`InviteRequired`
  components (both in `components/InviteRequired.tsx`).
- The monochrome Stitch design system lives in `styles.css`: `@theme` tokens
  for surfaces, ink, status, and typography with Commissioner and Red Hat Mono
  via `@fontsource`; graphite `.btn-graphite` controls; `.sb-fade-in` motion
  and reduced-motion handling. `src/lib/craft.ts` exposes the spring custom
  properties; `components/RollingNumber.tsx` wraps `@kitlangton/rolling-number`
  for Console's online/paired counts. Copy-to-clipboard feedback is shared via
  `src/lib/clipboard.ts`.
- `Console.tsx` polls `/api/devices` every 5s, shows the MCP URL, the
  `npx @shellbri/cli connect --url <origin>` command, device status, and
  revoke actions.
- `api.ts` is a same-origin `fetch` wrapper (`credentials: "same-origin"`).
  State-changing API routes require an `Origin` header matching the request
  origin (`hasValidOrigin` in `api.ts`); browsers send it automatically, tests
  must set it.
- The Worker serves `packages/web/dist` through `ASSETS`. Worker `predev`,
  `predeploy`, and `pretest` build the web package.

### Data model

D1 (`packages/worker/migrations/`):

- `users(id, github_id, google_id, login, email, created_at, updated_at)` —
  one row per provider identity; the same person on GitHub and Google gets two
  accounts until account linking exists.
- `console_sessions(token_hash, user_id, expires_at, created_at)`.
- `devices(id, user_id, name, platform, token_hash, protocol_version,
  created_at, last_seen_at, revoked_at)`.
  (The temporary `portals` table from `0004_portals.sql` is dropped by
  `0005_drop_portals.sql`; portal presence is tracked solely by open
  WebSockets in each device's DO.)
- `pairing_codes(code_hash, device_code_hash, binding_hash, code_challenge,
  device_name, platform, protocol_version, user_id, approved_at, denied_at,
  claimed_at, expires_at, created_at)`.
- `invites(token_hash, token, note, max_uses, uses, created_at, expires_at,
  used_at, used_by_user_id)` — `token_hash` is the id; the raw `token` is kept
  while the invite is active so the admin console can copy the link and is
  cleared once exhausted (migration `0003_invites.sql`).

KV `OAUTH_KV`: OAuth provider grants plus `console-login:<state>` records.
DO storage: `lastSeenAt` per device.

## Invariants and gotchas

1. **Origin guard.** Every request origin must equal the origin of
   `MCP_RESOURCE`. `wrangler.jsonc` has the production URL, so local dev needs
   `--var MCP_RESOURCE:http://localhost:8787/mcp`. Worker tests override
   `MCP_RESOURCE` in `vitest.config.ts` to `http://localhost:8787/mcp`; keep
   that override when changing the production origin. Changing the deployed
   origin also requires updating the GitHub/Google OAuth callbacks and
   re-pairing CLI devices (credentials are origin-bound).
2. **Protocol is the single source of truth.** All tool input schemas, WS
   message schemas, close codes, and `PROTOCOL_VERSION` live in
   `packages/protocol/src/index.ts`. Worker and CLI import them; never
   duplicate a schema. A breaking WS change bumps `PROTOCOL_VERSION` and both
   sides together.
3. **Adding a tool touches several places.** Schema in protocol; registration
   in `worker/src/index.ts`; `LOCAL_TOOLS` and a `handleCall` case in
   `cli/src/daemon.ts`; implementation in the relevant CLI module; tests on
   both sides. `tools/list` must work with no device online.
4. **Worker tests** use Miniflare bindings from `vitest.config.ts` (fake OAuth
   credentials, test migrations, test `MCP_RESOURCE`). `test/setup.ts` applies
   migrations and clears tables before each test. Tests call
   `SELF.fetch`/`exports.default.fetch` at `http://localhost:8787`; fake
   device WebSockets live in `device-ws.test.ts`.
5. **CLI tests** use temp directories and local `WebSocketServer` instances;
   no network. Search tests need `fd` and `rg` on PATH.
6. **fd/rg are required** for `find`/`grep`. CI installs `fd-find` and
   `ripgrep` and symlinks `fdfind` → `fd` on `GITHUB_PATH`. Do not add a slow
   Node fallback.
7. **Secrets.** `.dev.vars` is gitignored and must never be committed or
   printed. `.dev.vars.example` has blank values. No tokens, cookies, private
   keys, or full command arguments in logs. No dev-auth backdoor.
8. **CLI dependencies.** Runtime deps are `@earendil-works/pi-tui`, `diff`,
   `ws`, `zod`; they stay external in the esbuild bundle. `@shellbri/protocol`
   and `esbuild` are devDependencies; the protocol package is bundled into
   `packages/cli/dist/index.js` at build time and never published. Keep the CLI
   dependency list minimal.
9. **Generated types.** `packages/worker/src/env.d.ts` is generated by
   `wrangler types` and currently has a stale `MCP_RESOURCE` literal
   (`http://localhost:8787/mcp`). Regenerate after binding changes;
   `secrets.d.ts` and `oauth-env.d.ts` are manual augmentations.
10. **Build wiring.** `@shellbri/protocol` is private and built first; the CLI
    build bundles it with esbuild into `dist/index.js`, externalizing runtime
    deps and preserving the shebang and executable bit. The Worker package has
    no `build` script; root `pnpm run build` builds protocol, CLI, and web.
    Worker `predev`, `predeploy`, and `pretest` build protocol and web.
    `pnpm check` runs typecheck then tests, so web build errors surface
    during Worker tests.
11. **Web routing.** No router library; add a page component and a branch in
    `App.tsx`. API calls go through `api()`; POSTs need the browser's Origin
    header (tests must set it).
12. **Pairing security.** The browser-binding nonce must stay out of logs;
    codes are single-use and expire in 10 minutes; only hashes are stored.
    `/device/start` is rate-limited via the `DEVICE_START_LIMITER` binding
    (10/60s per IP); `/device/poll` and approvals are not rate-limited yet.
13. **Newest socket wins.** A second daemon for the same device replaces the
    first (close 4002); the replaced daemon treats it as fatal.
14. **NixOS dev shells.** Miniflare spawns the vendored `workerd` binary, which
    expects a `/lib64/ld-linux-x86-64.so.2` loader. Whether it loads is an
    environment concern (nix-ld or a jail exception), not a repo concern; if
    worker tests fail with `spawn ... workerd ENOENT`, fix the environment
    rather than adding repo-side binary patching.
15. **Publishing and versions.** `@shellbri/protocol` is private and bundled
    into `@shellbri/cli`; only `@shellbri/cli` is published. `packages/cli/package.json`
    is the single version source of truth. Releases use one tag `vX.Y.Z`
    matching that version; pushing the tag triggers `publish.yml`, which
    verifies the tag/version match, publishes `@shellbri/cli`, and creates the
    GitHub Release with notes generated by git-cliff from `cliff.toml`. Bump
    the CLI with `pnpm -C packages/cli version patch -m "chore(cli): bump version to %s"`
    and `git push --follow-tags`. Never publish the same version twice.
16. **Repo conventions.** GitHub Actions are pinned to `@vX` tags (not full
    SHAs); Dependabot updates them. Branch protection on `main` requires a PR
    and the `check` status; the user merges with admin bypass. Do not commit
    unless the user asks.
17. **Local dev state.** Apply D1 migrations locally before `wrangler dev`.
    Local D1/KV/DO state lives under `packages/worker/.wrangler/` (gitignored).
    Reset by deleting that directory and re-applying migrations.
18. **Deleted users lose MCP access immediately.** The `/mcp` apiHandler
    checks `userExists` per call and returns 401 `invalid_token` for grant
    props whose user row is gone (admin revoke path in `admin.ts`).
19. **Errors are values.** Device tool failures return `isError` results with
    actionable text; DO RPC returns `{ ok, result } | { ok, error }` rather
    than rejecting for device problems.

## How to change things

### Add or modify an MCP tool

1. Add/extend the zod input schema in `packages/protocol/src/index.ts`
   (device-scoped tools extend the base schema with `device`).
2. Register the tool in `createServer` in `packages/worker/src/index.ts` with
   title, description, annotations, and a handler that resolves the device and
   calls `callDeviceTool` (or `withDevice`).
3. Add the tool name to `LOCAL_TOOLS` and a `handleCall` case in
   `packages/cli/src/daemon.ts`; validate args with the protocol schema.
4. Implement the local behavior in the appropriate CLI module and return a
   `DeviceToolResult` via `textToolResult`/`errorResult`.
5. Add Worker tests (tool registration/forwarding/device resolution) and CLI
   tests (implementation, policy, truncation).

### Add a console API route

1. Add the handler in `packages/worker/src/api.ts`; use `getSessionUser` for
   auth and `hasValidOrigin` for state-changing POSTs.
2. Route it in `packages/worker/src/router.ts` with method checks.
3. Call it from the SPA through `api()` in `packages/web/src/api.ts`.
4. Add Worker tests covering auth, origin checks, and happy/error paths.

### Change the D1 schema

1. Add a new numbered migration in `packages/worker/migrations/` (do not edit
   applied migrations).
2. Update queries/types in `packages/worker/src/`.
3. Apply locally (`pnpm exec wrangler d1 migrations apply shellbri --local`) and
   remotely when deploying (`--remote`). Tests read the migrations directory
   automatically.

### Change the Web UI

1. Edit or add a page under `packages/web/src/pages/` and wire it in
   `packages/web/src/App.tsx`.
2. Use the shared components (Button, Card, Alert, StatusBanner, etc.) and the existing `api()` wrapper; keep the console
   command text in sync with the published package name (`@shellbri/cli`).
3. Build with `pnpm --filter @shellbri/web build` (or root `pnpm run build`); the
   Worker serves `packages/web/dist`.

### Change the CLI

1. Commands/flags/help live in `packages/cli/src/index.ts`; keep output plain
   terminal text.
2. Credential handling stays in `config.ts` (0600, atomic, origin-bound).
3. Daemon/protocol changes go through `daemon.ts` and the protocol schemas.
4. Add tests under `packages/cli/test/` using temp dirs and local servers.

### Change the WebSocket protocol

1. Update schemas and, if breaking, `PROTOCOL_VERSION` in
   `packages/protocol/src/index.ts`.
2. Update `DeviceSession` (`worker/src/device-session.ts`) and the CLI daemon
   (`cli/src/daemon.ts`) together.
3. Update `device-ws.test.ts` and `daemon.test.ts`; keep close-code behavior
   documented.

### Release and deploy

- Release:

  ```sh
  pnpm -C packages/cli version patch -m "chore(cli): bump version to %s"
  git push --follow-tags
  ```

  `pnpm version` bumps `packages/cli/package.json`, commits the bump, and
  creates `vX.Y.Z`; `git push --follow-tags` pushes the commit and tag. Use
  `minor` or `major` instead of `patch` as needed. The pushed tag triggers the
  Publish workflow, which verifies the tag matches the package version,
  publishes `@shellbri/cli`, and creates the GitHub Release with notes generated
  by git-cliff from `cliff.toml`. Changes to the private `@shellbri/protocol`
  package ship inside the bundled CLI, so bump the CLI to release them.
  `workflow_dispatch` remains available to publish the current CLI version
  manually without creating a release. Trusted publishing details and failure
  debugging are in `notes/DEPLOYMENT.md` §4.3–4.4. Never add an `NPM_TOKEN`
  secret.
- Deploy: update `MCP_RESOURCE` in `wrangler.jsonc` if the origin changes,
  apply remote D1 migrations, set OAuth secrets with `wrangler secret put`,
  then `pnpm run deploy`. Verify `/api/session`, console sign-in, pairing, and
  an MCP client OAuth flow. Full runbook: `notes/DEPLOYMENT.md` §3.

## Testing notes

- `pnpm check` is the gate: typecheck all workspaces, then tests. Worker
  tests run in Miniflare with local D1/KV/DO; CLI tests run in Node.
- Worker tests do not need real OAuth credentials; fake bindings are in
  `vitest.config.ts`. Do not add a login backdoor to make tests pass; insert
  D1 rows directly as existing tests do.
- CLI tests must not touch the real user config dir; use temp dirs and pass
  explicit workspace roots.
- `find`/`grep` tests require `fd` and `rg` on PATH (CI installs them; local
  nix environment has them).

## Deployment and publishing state

- Cloudflare: Worker `shellbri`, D1 `shellbri`, KV `OAUTH_KV`, DO
  `DeviceSession`; real ids are in `packages/worker/wrangler.jsonc`.
- Production GitHub OAuth app callback:
  `https://shellbri.j22.workers.dev/auth/github/callback`; homepage
  `https://shellbri.j22.workers.dev`.
- npm org `shellbri`; only `@shellbri/cli` is published, through the Publish
  workflow with SLSA provenance attestations (the v0.1.5+ workflow releases
  validated the trusted publisher permanently).
  `@shellbri/protocol` is private and bundled into the CLI.
- CI (`ci.yml`): `check` job runs typecheck/tests/build/pack. Dependency and
  supply-chain monitoring comes from Dependabot, the Socket GitHub App, and
  GitHub's built-ins — no CI step or secret needed.
- Publish (`publish.yml`): triggers on pushed `v*` tags and
  `workflow_dispatch`. The `publish` job (environment `npm`, permissions
  `contents: read` and `id-token: write`) installs fd/rg, runs check/build, then
  publishes `@shellbri/cli`. For `vX.Y.Z` tags it requires the tag to match
  `packages/cli/package.json` and fails other tag formats with
  `Expected vX.Y.Z`; `workflow_dispatch` publishes without a release. The
  `release` job then runs for `v*` tags with `contents: write`, generates notes
  from `cliff.toml` via `orhun/git-cliff-action@v4`, and creates or updates the
  GitHub Release with `gh`.
- Branch protection on `main`: PR required, `check` status required, no force
  pushes or deletions.
- `notes/DEPLOYMENT.md` is the source of truth for the human deploy/publish
  steps; update it when the real UI or workflow changes.

## Scope and non-goals

- No GUI automation, screenshots, mouse/keyboard control, browser automation,
  clipboard sync, or remote desktop.
- No PTY/ConPTY in v1; pipes only. No PDF/XLSX/DOCX parsing, URL fetching, MCP
  UI resources/ext-apps, billing, paid plans, local stdio mode, or device
  sharing between accounts.
- No inbound network access to the user's machine; the CLI connects outbound.
- No OS-level sandboxing claim. `exec` runs with the daemon user's real
  permissions; file tools have workspace checks, not a shell boundary.
- Do not collect Overleaf credentials or LaTeX projects here; `../overleaf-mcp/`
  is a separate product. Never modify `../corpus/`.

## Known gaps and next ideas

- Codemode (model-written JS in a QuickJS-like sandbox calling device tools in
  one MCP call) is a planned later slice; do not mix it into tool-core work.
- PAT support for OAuth-less MCP clients is a P1 idea.
- Rate limiting covers `/device/start` only (`DEVICE_START_LIMITER`);
  `/device/poll` and browser approvals are not rate-limited yet.
- Chunked WebSocket envelopes for large payloads are not implemented; frames
  are bounded by tool schemas and truncation.
- The JSONL audit log has no rotation or size cap; records are small and
  caller-owned under the config directory.
- Google sign-in is implemented but unconfigured; account linking across
  providers is not implemented.
- Usage dashboard, OS service install helpers, and PTY support are not built.
- `packages/worker/src/env.d.ts` has a stale generated `MCP_RESOURCE` literal.

## Credits and inspiration

Do not claim this as a fork of another project.

- [Desktop Commander MCP](https://github.com/wonderwhy-er/DesktopCommanderMCP)
  (MIT): design reference for the tool surface and remote-device UX.
- [Pi](https://github.com/earendil-works/pi) (MIT): design reference for
  bounded/truncated outputs, line-numbered reads, atomic writes, exact-match
  edits, and actionable tool results.
- Cloudflare patterns in `../corpus/workers-oauth-provider/`,
  `../corpus/agents/`, and `../corpus/ai/` are library/example references, not
  vendored code.

## Rules for coding agents

- Read this file and the relevant source before broad changes. If a design
  choice here conflicts with a newer finding, update this file in the same
  change and tell the user.
- No emojis in commits/issues/comments/code. No cheerful filler. Explain
  non-trivial designs as problem → concrete trace → solution.
- No `any` unless unavoidable; validate at network/process boundaries; do not
  add runtime checks for values TypeScript already guarantees.
- Keep shell output concise and do not chain shell commands with noisy
  separators.
- Never modify `../corpus/`, and never begin the other project from this
  folder.
- Never commit unless the user asks.
- Never print or commit secrets; `.dev.vars` stays local.
- The user runs deploy/publish commands themselves when asked. The browse tool
  may be used to look at their browser, but do not automate actions when they
  say "tell me, don't automate".
- Prefer mainstream conventions: GitHub Actions `@vX` tags (not full SHAs),
  Dependabot, minimal CLI dependencies, SolidJS + Tailwind for the web UI,
  plain terminal output for the CLI.
