# AGENTS.md — shellbri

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
- npm: `@shellbri/cli` (bin `shellbri`) is the only published package, from a
  manual local publish (no provenance yet). `@shellbri/protocol` is private and
  bundled into the CLI at build time.
- Workspace root: this directory. `../corpus/` is read-only reference material.

## Current status

- Worker tests: 35 across 7 files. CLI tests: 119 across 11 files.
  `pnpm check` and `pnpm build` are green.
- Implemented: OAuth 2.1 provider (DCR + CIMD), consent page, GitHub/Google
  sign-in, console sessions, device pairing with browser-binding nonce,
  `DeviceSession` Durable Object, CLI `connect`/`daemon`/`status`/`logout`,
  inline audit TUI and JSONL audit log, SolidJS + Tailwind console, and the tool
  set listed below.
- GitHub sign-in is verified end to end. Google sign-in is implemented but not
  configured (no Google credentials in `.dev.vars`).
- Trusted publishing setup is in progress: GitHub `npm` environment, a trusted
  publisher connection for `@shellbri/cli`, and 2FA-disallow-tokens. The first
  `vX.Y.Z` workflow release validates the configuration. See
  `notes/DEPLOYMENT.md` §4.3–4.4.
- Not built yet: codemode (QuickJS sandbox), PATs for OAuth-less clients,
  rate limiting, chunked WebSocket envelopes, usage dashboard, OS service
  install helpers, PTY support, account linking across providers.

## Commands

Run from the repository root unless noted.

```sh
npm install
npm run check          # typecheck + tests for all workspaces
npm test               # tests only
npm run typecheck
npm run build          # protocol, cli, web (worker has no build script)
npm run dev            # worker dev; predev builds protocol + web
npm run deploy         # wrangler deploy; predeploy builds protocol + web
```

Local Worker development:

```sh
cd packages/worker
npx wrangler d1 migrations apply shellbri --local
npx wrangler dev --var MCP_RESOURCE:http://localhost:8787/mcp
```

`wrangler.jsonc` currently points `MCP_RESOURCE` at the production origin, so
the `--var` override is required for local dev. Use `http://localhost:8787`,
not `127.0.0.1`, and register OAuth callbacks for that origin.

Single test file:

```sh
npm test -w @shellbri/cli -- test/config.test.ts
npm test -w @shellbri/worker -- test/device.test.ts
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
npx wrangler types --include-runtime=false src/env.d.ts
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
    src/auth.ts             /auth/:provider/callback for MCP consent.
    src/login.ts            Console login start/callback.
    src/providers.ts        GitHub/Google OAuth URLs, token exchange, profiles.
    src/session.ts          Console session cookie + D1 session rows.
    src/users.ts            Upsert user by provider id.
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
                            TUI/plain/read-only mode selection.
    src/api.ts              Pairing HTTP client, PKCE, origin normalization.
    src/config.ts           device.json credential store (0600, atomic).
    src/events.ts           Typed daemon event bus and tool-call summaries.
    src/audit.ts            JSONL audit log at <config-dir>/audit.jsonl.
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
                            /authorize, /invite-required; dev-only /lab route.
    src/api.ts              fetch wrapper, ApiError, formatting helpers.
    src/lib/                Shared helpers: craft tokens/reduced motion,
                            clipboard feedback, status tone classes.
    src/components/         AppShell, AuthFrame, Logo, Icon, Button, Card,
                            Alert, CodeField, StatusPill, PageHeader, Spinner,
                            StatusBanner, InviteRequired, RelayVisualizer.
    src/pages/              Landing, Login, Console, DeviceVerify, Consent,
                            InviteRequiredPage, AdminInvites, Lab (dev-only,
                            excluded from prod).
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
   - Everything else goes to `defaultHandler` → `handleDefaultRequest` in
     `router.ts`.
3. `router.ts` handles `/api/*`, `/login/:provider`,
   `/auth/:provider/callback`, `/device/start|poll|revoke|ws`, then falls back
   to `env.ASSETS.fetch` for the SolidJS SPA (`packages/web/dist`, SPA
   fallback, `run_worker_first: true`).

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
- There is no dev-auth backdoor. Tests insert users/sessions directly into D1.

### Device pairing and credentials

- `POST /device/start` (body: `client_id: "shellbri-cli"`, `name`, `platform`,
  `protocolVersion`, PKCE S256 `code_challenge`) creates a `pairing_codes` row
  and returns `user_code` (`XXXX-XXXX`, alphabet excludes `0/O/1/I`),
  `device_code`, `verification_uri` (`/device?code=...&binding=...`),
  `expires_in` (600s), `interval` (2s).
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
  Worker, strips the header, sets `X-Shellbri-Device-Id`, and forwards to
  `DEVICE_SESSION.idFromName(device.id)`.
- Revocation: `POST /device/revoke` (CLI) or console
  `/api/devices/:id/revoke` / `/api/devices/revoke-all` sets `revoked_at` and
  calls the DO's `revoke()` to close the socket with code 4001.

### Device transport

- JSON WebSocket messages validated by zod discriminated unions in
  `packages/protocol`: device→server `hello`, `pong`, `result`; server→device
  `welcome`, `call`, `cancel`, `ping`.
- Close codes: 4001 revoked, 4002 replaced, 4003 protocol error, 4004
  heartbeat timeout.
- `DeviceSession` DO: one per device id; newest socket wins (old socket closed
  with 4002); heartbeat ping every 25s with 10s pong timeout; up to 32 active
  calls at once plus a 64-call FIFO queue (rejects only when both are full);
  deadlines start at acceptance with a 15s queue-wait cap, and promoted queued
  calls forward only their remaining budget; call timeout is
  `deadlineMs + 5s`; pending/queued calls fail on disconnect, revoke, or
  replacement; `lastSeenAt` is stored in DO storage and written to
  `devices.last_seen_at`. Caller-supplied call ids are rejected if already
  active/queued; `cancelCall(id, reason)` resolves a queued/active call, sends
  `{type: "cancel", id, reason}`, frees the slot immediately, and records a
  short-lived tombstone for cancels that race ahead of registration.
- The DO keeps socket/pending state in memory (not hibernatable). Eviction
  drops the socket and fails pending calls; the daemon reconnects.
- MCP tool handlers check `ctx.mcpReq.signal` before device resolution and
  forward it through `callDeviceTool`: aborting a modern per-request HTTP call
  or a legacy stateless/connection call invokes the DO's `cancelCall` (kept
  alive with `waitUntil`), and the abort listener is removed in `finally`.
- CLI daemon (`daemon.ts`): connects with the bearer header, sends `hello`
  with `capabilities` (all `LOCAL_TOOLS`, or only read/search/process-inspection
  tools under `--read-only`), answers `ping`, runs `call` messages, and a wire
  `cancel` invokes `cancelCall(id, reason)` to kill in-flight
  `exec`/`start_process` and tracked process sessions; reconnects with bounded
  exponential backoff (1s→30s, jitter). 401 and close codes 4001/4002/4003 are
  fatal; heartbeat timeout and network errors reconnect. Under `--read-only`,
  `exec`, `write`, `edit`, `start_process`, `send_input`, and `stop_process`
  are refused before dispatch with `Tool "<name>" is disabled: daemon is
  running in read-only mode.` and emitted as `blocked`.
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
  `timestamp`, `tool`, `summary`, `status`, `durationMs`. It never stores raw
  args, output, or credentials.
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

Device resolution (`resolveOnlineDevice`): explicit `device` matches id first,
then exact name (case-insensitive); without it, exactly one online device is
used; zero or multiple online devices return an actionable `isError` result
listing names/ids. Offline devices return a "start the daemon" message.

- `exec` — shell command via `exec.ts`/`process-sessions.ts`; `yieldTimeMs`
  (default 10s) returns a `sessionId` if still running; `timeoutMs` kill budget
  (default 30s, max 120s); output spooled to a temp file; bounded result keeps
  the tail with the exit/timeout/cancel header outside and an
  `[earlier output truncated; …; full log: <path>]` notice.
- `start_process`, `read_process`, `send_input`, `stop_process`,
  `list_sessions` — persistent process sessions (`process-sessions.ts`).
  `read_process` uses an opaque cursor; max 32 sessions (oldest finished
  evicted first; clear error when all 32 are running); 2 MiB output cap; spool
  dir `os.tmpdir()/shellbri-sessions`; 10-minute TTL after exit; stop sends
  signal then SIGKILL after 2s grace. `start_process` checks its abort signal
  before spawning and returns `Cancelled: request cancelled.` if cancelled.
- `read`, `attach_file`, `write`, `edit`, `ls` — `fs-tools.ts`. Paths resolve
  against the primary workspace root, realpath-checked to stay inside workspace
  roots; blocked paths (config dir, `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`,
  `~/.password-store`, `~/.config/gcloud`, `~/.config/shellbri`) and any
  `device.json` are refused. `read` is 1-based line offset with a `next`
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
- Shared truncation contract (`truncate.ts`): 2000 lines / 50 KiB, whichever
  first, whole lines except safe oversized single-line handling, with
  continuation notices (`truncateHead` for read/search; `truncateTail` for
  `exec` results). Tool errors are `isError: true` results with actionable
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

- SolidJS + Tailwind SPA in `packages/web`. `App.tsx` switches on
  `window.location.pathname`: `/` Landing, `/login` Login, `/console` Console,
  `/device` DeviceVerify, `/authorize` Consent, `/admin/invites` AdminInvites,
  and `/invite-required` InviteRequiredPage. No client router. `/login`,
  `/device`, `/authorize`, and `/invite-required` render frameless on the
  `#09090b` canvas (no navbar, no outer Card); auth pages share `AuthFrame`,
  DeviceVerify and Consent expose `*View` components for Lab, and invite
  gating uses the composable `InviteGate`/`InviteRequired` components.
- The monochrome Stitch design system lives in `styles.css`: `@theme` tokens
  for surfaces, ink, status, and typography with Commissioner and Red Hat Mono
  via `@fontsource`; graphite `.btn-graphite` controls; `.sb-fade-in` motion
  and reduced-motion handling. `src/lib/craft.ts` exposes the spring custom
  properties; `Console.tsx` uses `@kitlangton/rolling-number` for online/paired
  counts. Copy-to-clipboard feedback is shared via `src/lib/clipboard.ts`.
- `/lab` is a dev-only route (`import.meta.env.DEV`) rendering DeviceVerify
  ready/approved/denied/error, Consent pending/loopback, and Landing relay
  states side by side with `@kitlangton/knobs` spring tuning (dev dependency).
  It and the knobs panel are excluded from the production bundle.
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
- `pairing_codes(code_hash, device_code_hash, binding_hash, code_challenge,
  device_name, platform, protocol_version, user_id, approved_at, denied_at,
  claimed_at, expires_at, created_at)`.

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
    no `build` script; root `npm run build` builds protocol, CLI, and web.
    Worker `predev`, `predeploy`, and `pretest` build protocol and web.
    `npm run check` runs typecheck then tests, so web build errors surface
    during Worker tests.
11. **Web routing.** No router library; add a page component and a branch in
    `App.tsx`. API calls go through `api()`; POSTs need the browser's Origin
    header (tests must set it).
12. **Pairing security.** The browser-binding nonce must stay out of logs;
    codes are single-use and expire in 10 minutes; only hashes are stored.
    Rate limiting on `/device/start`, `/device/poll`, and approvals is not
    implemented yet.
13. **Newest socket wins.** A second daemon for the same device replaces the
    first (close 4002); the replaced daemon treats it as fatal.
14. **Errors are values.** Device tool failures return `isError` results with
    actionable text; DO RPC returns `{ ok, result } | { ok, error }` rather
    than rejecting for device problems.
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
3. Apply locally (`npx wrangler d1 migrations apply shellbri --local`) and
   remotely when deploying (`--remote`). Tests read the migrations directory
   automatically.

### Change the Web UI

1. Edit or add a page under `packages/web/src/pages/` and wire it in
   `packages/web/src/App.tsx`.
2. Use the shared components (Button, Card, Alert, StatusBanner, etc.) and the existing `api()` wrapper; keep the console
   command text in sync with the published package name (`@shellbri/cli`).
3. Build with `npm run build -w @shellbri/web` (or root `npm run build`); the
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
  then `npm run deploy`. Verify `/api/session`, console sign-in, pairing, and
  an MCP client OAuth flow. Full runbook: `notes/DEPLOYMENT.md` §3.

## Testing notes

- `npm run check` is the gate: typecheck all workspaces, then tests. Worker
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
- npm org `shellbri`; only `@shellbri/cli` is published (manual initial
  publishes, no provenance). `@shellbri/protocol` is private and bundled into
  the CLI. The trusted publisher connection for `@shellbri/cli` must use owner
  `kshg9`, repo `shellbri`, workflow `publish.yml`, environment `npm`; the
  GitHub `npm` environment must exist. Unvalidated connections expire after 48
  hours; the first successful workflow publish validates them permanently.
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
- Rate limiting for pairing endpoints and approvals is not implemented.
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
