# AGENTS.md — shellbri

Remote MCP service: a model calls tools on a Cloudflare Worker, which relays
them over a WebSocket to a CLI daemon on the user's machine. The cloud never
runs commands itself. Detail: `notes/ARCHITECTURE.md`.

## Commands

pnpm only. On NixOS prefix with `nix develop -c`.

```sh
pnpm check                                          # typecheck + all tests
pnpm --filter @shellbri/cli test test/exec.test.ts  # one test file
pnpm build
pnpm run deploy:dry-run                             # safe preview
```

## Where things live

| Change | File |
| --- | --- |
| Tool input schema, WebSocket messages | `packages/protocol/src/index.ts` |
| Tool registration and description | `packages/worker/src/index.ts` |
| Tool dispatch on the machine | `packages/cli/src/daemon.ts` |
| Busy sign (per-portal lock) | `packages/cli/src/busy.ts` |
| Audit log, secret redaction, history | `packages/cli/src/audit.ts` |
| exec, process sessions | `packages/cli/src/exec.ts`, `process-sessions.ts` |
| File tools, path checks | `packages/cli/src/fs-tools.ts` |
| find, grep | `packages/cli/src/search-sessions.ts` |
| Device DO (multi-portal sockets), heartbeat | `packages/worker/src/device-session.ts` |
| Sign-in, pairing, invites | `packages/worker/src/{login,auth,devices,invites}.ts` |
| Web console | `packages/web/src` |

## Recipes

**Change a tool's arguments:** schema in protocol, then the handler in the CLI,
then the forwarding object in `worker/src/index.ts` (fields are copied one by
one, so a new one is silently dropped if you skip this), then a CLI test.

**Add a tool:** the above, plus the name in `LOCAL_TOOLS` and a `handleCall`
case in `daemon.ts`.

**Finish any change:** run `pnpm check`, and update `notes/USAGE.md` or
`notes/ARCHITECTURE.md` if behaviour changed.

## Rules that must not break

- Redirect targets: check the **result** of URL normalisation, not only the
  input (`/..//evil.com` becomes `//evil.com`).
- Every path from a tool call goes through `resolveExisting` or
  `resolveWritable`.
- Put `--` before user-supplied patterns passed to `fd` or `rg`.
- The command blocklist is a typo guard, not a security boundary. Do not
  describe it as one.
- Older daemons stay in use after a Worker deploy. A protocol change must not
  break them, or must be called out.
- Never show `lockId` in errors, history, or logs (only in the `start_work`
  reply).
- Never print or commit secrets (`.dev.vars`).

## Do not

- Deploy, publish, push or tag unless asked.
- Append `--dry-run` to `pnpm deploy`: some pnpm versions drop it and deploy
  for real. Use `pnpm run deploy:dry-run`.
- Commit unless asked.
- Add a sandbox or approval step; the project is deliberately YOLO.
- Edit `../corpus/`.

## Stop and ask

Anything touching auth, pairing, encryption, the WebSocket protocol or a D1
migration: say what you plan first, or hand it to a stronger model.

## Release

Worker: `pnpm run deploy`. CLI: bump with
`pnpm -C packages/cli version patch -m "chore(cli): bump version to %s"`, then
`git push --follow-tags`. Deploy the Worker before restarting daemons.
