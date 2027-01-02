# Using shellbri

Self-hosted remote MCP service on Cloudflare. One MCP URL, automatic OAuth,
GitHub/Google sign-in, and a local CLI/daemon that runs tools on paired machines.

Current state: MCP `ping`, `list_devices`, `exec`, process sessions
(`start_process`, `read_process`, `send_input`, `stop_process`,
`list_sessions`), filesystem tools (`read`, `attach_file`, `write`, `edit`,
`ls`), session-based search (`find`, `grep`, `get_more_results`, `stop_search`),
`get_config`, busy sign (`start_work`, `finish_work`), and `history`; OAuth
discovery, consent page, GitHub/Google sign-in, a SolidJS + Tailwind web
console, device pairing, multi-portal connections per device, and a `shellbri`
CLI that pairs a machine and keeps folders connected over WebSockets.

The deployed instance is at `https://shellbri.j22.workers.dev` (MCP endpoint
`https://shellbri.j22.workers.dev/mcp`). See `notes/DEPLOYMENT.md` for the full
guide to local testing, GitHub CI, Cloudflare deployment, and npm publishing
with trusted publishing.

## Local development

```sh
pnpm install
pnpm run typecheck
pnpm test
pnpm run build
```

Apply the D1 schema locally, then start the Worker:

```sh
cd packages/worker
pnpm exec wrangler d1 migrations apply shellbri --local
pnpm exec wrangler dev --var MCP_RESOURCE:http://localhost:8787/mcp
```

Open `http://localhost:8787`. Use `localhost`, not `127.0.0.1`, and keep the
`--var` override: `wrangler.jsonc` points `MCP_RESOURCE` at the production
origin, and the Worker rejects requests whose origin does not match it.

The web console lives in `packages/web` (SolidJS + Vite + Tailwind v4).
`pnpm run dev` and `pnpm run build` build it automatically; the Worker serves the
built `packages/web/dist` through its `ASSETS` binding. The console talks to the
Worker's JSON API under `/api/*` (`/api/session`, `/api/devices`,
`/api/device`, `/api/authorize`).

## Console and device pairing

Open `http://localhost:8787` (or the deployed origin) and sign in with GitHub.
The console shows the MCP URL to add to a client and the devices paired with
your account, with live online/offline status.

To pair a machine locally, build the CLI and run:

```sh
pnpm run build
node packages/cli/dist/index.js connect --url http://localhost:8787 --name "my laptop"
```

The CLI prints an 8-character code and a verification URL. Open the URL while
signed in to the console, confirm the code matches, and click **Verify device**.
The CLI then saves credentials to the platform config directory (mode `0600`):
Linux `~/.config/shellbri/device.json` (or `$XDG_CONFIG_HOME/shellbri`), macOS
`~/Library/Application Support/shellbri/device.json`, Windows
`%APPDATA%\shellbri\device.json`.

After pairing once, you can run `shellbri connect` in several project folders
at the same time. Each folder connects as its own **portal** (named after the
folder, keyed by a hash of its full path) without re-pairing or changing other
portals. Starting a second daemon in the same folder replaces the first; other
folders stay online. A portal is listed in `list_devices` and the web console
only while it is connected; stopping the daemon removes it from the list.
Revoking the device disconnects every portal.

After pairing, `connect` keeps the daemon running in the foreground, so the
portal stays online and can run commands. It reconnects automatically with
backoff; pressing Ctrl+C only takes that portal offline.

In a terminal, `connect` and `daemon` show an inline audit TUI below the
current output (no alt-screen, scrollback preserved) using the full terminal
height. It renders compact cards newest at the bottom, auto-tails new calls,
and freezes the view when you navigate up:

- `Up`/`Down` or `k`/`j` — always move the selection through the stream;
  re-enter auto-tail at the newest call.
- `Enter` — expand or collapse the selected card inline (full command plus up
  to 30 lines of output, or a colored unified diff for `edit`/`write`). Command
  cards show the latest/lower output lines with a `… N earlier lines (z pager)`
  hint at the top; other cards show the start with a remaining-lines hint. It
  does not take over `j`/`k`.
- `z` — open a read-only pager for the selected card's full output/diff
  (`j`/`k` scroll, `Ctrl+D`/`Ctrl+U` page, `Esc`/`z` back to the stream). It
  opens command cards at the tail and follows live output while at the bottom
  (holding position once you scroll up); running commands use a bounded live
  tail buffer, and finished cards read the full spool file.
- `/` — live filter by tool, path, command, `blocked`, or `error`. `Esc` clears
  and exits filter mode; `Enter` keeps the filter.
- `p` — pause or resume the daemon. While paused, new calls fail immediately
  with `Daemon paused by user` and stay marked `BLOCKED`; the WebSocket stays open.
- `x` — send `SIGTERM` to the selected running `exec`/`start_process` call (or
  its active process session).
- `q` or `Ctrl+C` — restore the terminal, close the WebSocket, and exit.

Completed, blocked, and failed calls are also appended as JSONL to
`<config-dir>/audit.jsonl` (`0o600`) with `timestamp`, `portalId`, `tool`,
redacted `summary`, `status`, and `durationMs`. Raw args, output, `lockId`, and
device credentials are never written there. Pass `--plain` (or run without a TTY) to disable the TUI and get
one-line stdout logs instead. Plain mode prints a startup line with the active
mode (`read-only` or `read-write`), workspace roots, and audit log path; each
call line includes the tool name, and blocked/error lines append the result
reason so read-only refusals are self-explanatory. The TUI also shows the
sanitized reason under collapsed blocked cards and keeps a `read-only` badge in
the footer even on narrow layouts.

Pass `--read-only` to `connect` or `daemon` to serve only read/search tools.
In that mode `exec`, `write`, `edit`, `start_process`, `send_input`,
`stop_process`, `start_work`, and `finish_work` are refused immediately with
`Tool "<name>" is disabled: daemon is running in read-only mode.` and stay
marked `BLOCKED`; `read`, `attach_file`, `ls`, `find`, `grep`,
`get_more_results`, `stop_search`, `read_process`, `list_sessions`,
`get_config`, and `history` remain available. The `hello` capabilities advertise only the
allowed tools, `get_config` reports `"readOnly": true`, and the TUI footer shows
a `read-only` badge. The flag is per run and is not saved in `device.json`;
pass it to each `connect` or `daemon` invocation (including after
`connect --no-daemon`).

Pass `--shell-wrapper "<command>"` (or set `SHELLBRI_SHELL_WRAPPER`) to prefix
every `exec`/`start_process` command, for example
`--shell-wrapper "nix develop -c"` to run inside a Nix dev shell. Arguments are
split on whitespace (no quoting). When the wrapper is `nix develop -c` and no
`flake.nix` exists above the command's working directory, the command runs
unwrapped, since `nix develop` fails outside a flake.

Other CLI commands:

```sh
node packages/cli/dist/index.js daemon                 # reconnect with saved credentials
node packages/cli/dist/index.js daemon --plain         # one-line logs instead of the TUI
node packages/cli/dist/index.js daemon --read-only     # refuse exec and mutating tools
node packages/cli/dist/index.js daemon --shell-wrapper "nix develop -c"  # run commands in a dev shell
node packages/cli/dist/index.js status
node packages/cli/dist/index.js --version              # or -v
node packages/cli/dist/index.js logout                 # revoke the device and remove credentials
node packages/cli/dist/index.js connect --force        # pair a new device
node packages/cli/dist/index.js connect --read-only    # pair and serve read-only
```

`logout` revokes the device on the server and removes the local credential.
`status` never prints the credential and shows the audit log path. The published equivalents are
`npx @shellbri/cli connect`, `npx @shellbri/cli daemon`,
`npx @shellbri/cli status`, and `npx @shellbri/cli logout`.

## Using tools through an MCP client

Add `http://localhost:8787/mcp` (or `https://shellbri.j22.workers.dev/mcp`) as
an MCP connector in a client that supports OAuth discovery, sign in, and you
can call the device tools:

- `exec` — run a shell command on one of your paired devices. If it is still
  running after `yieldTimeMs` (default 10s), it returns a `sessionId` instead of
  blocking; full output is spooled to a file on the device. Over-budget results
  keep the first 400 lines/10 KiB and the last 1600 lines/40 KiB, separated by a
  `[... N lines omitted; call read_process with sessionId=… cursor=… to read on …]`
  marker, with the exit/timed-out/cancelled line at the top and an
  `[output truncated; …; sessionId=…; full log: <path>]` notice at the end.
  Truncated sessions stay readable with `read_process` until they expire.
- `start_process` / `read_process` / `send_input` / `stop_process` /
  `list_sessions` — persistent process sessions for REPLs and long-running jobs.
  Up to 32 process sessions can exist at once; finished ones are evicted
  oldest-first and expire 60 minutes after exit, and starting another while all
  32 are running returns a clear
  error. `read_process` uses an opaque cursor so output is neither lost nor
  duplicated.
- `read` / `write` / `edit` / `ls` — work with files inside a device's
  workspace. `read` takes one `path` or up to 20 `files` entries (each with its
  own 1-based `offset`/`limit`) sharing a 100 KiB output budget, pages by
  1-based line `offset`, and returns a continuation notice when more lines
  remain. `write` supports `append` and atomic replace;
  concurrent `write`/`edit` calls to the same canonical path are serialized
  in-process. `edit` takes an `edits[]` batch of exact, unique, non-overlapping
  replacements and returns a unified diff plus the first changed line.
- `attach_file` — retrieve one workspace file as an MCP result when the model
  actually needs the file itself (for example an image or PDF), instead of
  making the user download and paste it. Use it sparingly: `read` is far more
  efficient for text/code. Images and audio come back as native MCP content
  blocks; PDFs and other binaries come back as embedded resources with a short
  text descriptor; small text files come back as text. Files are confined to
  workspace roots and local policy, with a 5 MiB total cap and a 64 KiB cap for
  inline text.
- `get_config` — non-secret daemon policy: workspace roots, `readOnly` mode,
  blocked paths, blocked command patterns, and a reminder that `exec` is not
  sandboxed.
- `find` / `grep` — search with `fd`/`ripgrep` (respects `.gitignore`). They
  return a bounded first page plus a `sessionId`; use `get_more_results` to
  page and `stop_search` to cancel. Both binaries must be installed on the
  paired machine.
- `start_work` / `finish_work` — per-portal busy sign kept in daemon memory.
  Call `start_work(note)` before changing files to get a `lockId`, pass
  `lockId` on `write`, `edit`, `exec`, `start_process`, `send_input`, and
  `stop_process`, and call `finish_work(lockId)` when done (`force: true`
  clears it without the id when explicitly requested). While busy, `write` and
  `edit` without the matching `lockId` are refused, commands still run with a
  warning at the top, and reads/searches are never blocked. The sign expires
  after 10 minutes idle (never while a matching call is running).
- `history` — read-only tool returning the last 20 (max 100) `audit.jsonl`
  records for the portal (time, tool, redacted summary, status, duration) plus
  the current busy note, with no command output. Works in `--read-only` mode
  and across daemon restarts.

Local policy is defense-in-depth, not an OS sandbox: file tools stay inside the
workspace roots and refuse the daemon config dir and common credential dirs
(`~/.ssh`, `~/.aws`, etc.); `exec`/`start_process` refuse a small default list
of catastrophic commands (extend with `SHELLBRI_BLOCKED_COMMANDS`, one regex per
line). Starting the daemon with `--read-only` additionally blocks all exec and
mutating/process-control tools at the daemon gate.

Exactly one online portal/device is used automatically, or pass `device` with a
portal name or id when several are online (duplicate names return an error
listing candidates). Follow-up calls (`read_process`, `get_more_results`, etc.)
route back to the portal that started the session automatically. `exec` runs with the daemon user's permissions (not
sandboxed). File paths are relative to the workspace root you chose at connect
time and cannot escape it. Output is bounded with truncation notes, and `write`/
`edit` replace files atomically.

## Sign-in providers

Copy `packages/worker/.dev.vars.example` to `packages/worker/.dev.vars` and fill
in the credentials you create below. Leave a provider's two values blank to hide
its button. Never commit `.dev.vars`.

### GitHub OAuth app

1. Open <https://github.com/settings/developers> -> **New OAuth App**.
2. Homepage URL: `http://localhost:8787`
3. Authorization callback URL: `http://localhost:8787/auth/github/callback`
4. Register the app, then put its Client ID and a generated client secret in
   `.dev.vars` as `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.
5. For a deployed Worker, add a second callback URL using your deployed origin
   (or create a separate production OAuth app) and run:

   ```sh
   cd packages/worker
   pnpm exec wrangler secret put GITHUB_CLIENT_ID
   pnpm exec wrangler secret put GITHUB_CLIENT_SECRET
   ```

### Google OAuth client

1. Open <https://console.cloud.google.com/apis/credentials> -> **Create
   credentials** -> **OAuth client ID** -> **Web application**.
2. Authorized JavaScript origin: `http://localhost:8787`
3. Authorized redirect URI: `http://localhost:8787/auth/google/callback`
4. Put the Client ID and Client secret in `.dev.vars` as `GOOGLE_CLIENT_ID` and
   `GOOGLE_CLIENT_SECRET`.
5. For a deployed Worker, add your deployed callback URI to the same client and
   set the secrets with `pnpm exec wrangler secret put`.

If Google shows a "Google hasn't verified this app" screen while testing, use
**Advanced** -> continue; add test users in the OAuth consent screen settings
while the app is in testing mode.
