# shellbri

Self-hosted remote MCP on Cloudflare. One MCP URL with OAuth, plus a CLI that
pairs your machines and runs tools on them.

- Live: <https://shellbri.j22.workers.dev> (MCP: `https://shellbri.j22.workers.dev/mcp`)
- npm: [`@shellbri/cli`](https://www.npmjs.com/package/@shellbri/cli), [`@shellbri/protocol`](https://www.npmjs.com/package/@shellbri/protocol)
- License: MIT

## Quick start

```sh
npx @shellbri/cli connect --url https://shellbri.j22.workers.dev --name "my laptop"
```

Approve the 8-character code in the browser, then add the MCP URL to your
client. The CLI keeps the machine connected and runs tool calls locally, with
an inline audit TUI and a local JSONL audit log.

## Development

```sh
npm install
npm run check
npm run build
```

## Notes

- [notes/USAGE.md](./notes/USAGE.md) — local dev, pairing, tools, sign-in providers
- [notes/DEPLOYMENT.md](./notes/DEPLOYMENT.md) — Cloudflare deploy, CI, npm publishing
- [notes/TODO.md](./notes/TODO.md) — next tasks
- [AGENTS.md](./AGENTS.md) — architecture and contributor/agent guide
