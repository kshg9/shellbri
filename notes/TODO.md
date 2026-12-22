# TODO

## 1. OpenCode-style edit rendering in the terminal

Observability for the CLI (`packages/cli`): render file edits the way OpenCode
does in the terminal — clear before/after diffs, highlighted changed lines, and
a readable progression of what was written, patched, or appended — instead of
the current plain text results. Aims: the user watching the daemon should see
at a glance what each tool call changed on their machine.
