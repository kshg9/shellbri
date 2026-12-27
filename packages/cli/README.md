# shellbri

Connect local machines to your self-hosted [shellbri](https://github.com/kshg9/shellbri) remote MCP server.

## Usage

```sh
npx @shellbri/cli connect --url https://mcp.example.com --name "my laptop"
npx @shellbri/cli daemon
npx @shellbri/cli daemon --read-only
npx @shellbri/cli status
npx @shellbri/cli logout
```

`connect` pairs the machine through your browser (8-character code), saves the
device credential under the platform config directory with mode `0600`, and
keeps the daemon connected in the foreground. `daemon` reconnects with saved
credentials. `--plain` disables the inline TUI in favor of one-line logs, and
`--read-only` (per run, for `connect` or `daemon`) blocks `exec`, `write`,
`edit`, and process-control tools while keeping read/search tools available.
`logout` revokes the device on the server and removes the local credential.

## Requirements

- Node.js 22 or newer.
- `fd` and `ripgrep` (`rg`) on `PATH` for the `find` and `grep` tools.

## Security

The daemon runs shell commands and file tools with your user's permissions.
Workspace roots and a small local policy limit file access and catastrophic
commands, but this is defense-in-depth, not an OS sandbox. See the repository's
`notes/USAGE.md` and `notes/DEPLOYMENT.md` for details.
