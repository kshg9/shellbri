import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";

export type RelayTool = "read" | "grep" | "exec" | "write";
export type RelayStatus = "idle" | "routing" | "returning" | "done" | "blocked";

const TOOLS: RelayTool[] = ["read", "grep", "exec", "write"];

const NODES = [
  { label: "AI Client", detail: "MCP call" },
  { label: "Cloudflare Worker", detail: "OAuth + route" },
  { label: "Outbound WS", detail: "Device relay" },
  { label: "Local Machine", detail: "shellbri daemon" },
] as const;

interface PreviewLine {
  text: string;
  tone?: "muted" | "ok" | "error" | "add" | "del" | "accent";
}

function requestLine(tool: RelayTool): PreviewLine {
  switch (tool) {
    case "read":
      return { text: "> read packages/web/src/App.tsx", tone: "accent" };
    case "grep":
      return { text: '> grep "readOnly" packages/', tone: "accent" };
    case "exec":
      return { text: "$ pnpm check", tone: "accent" };
    case "write":
      return { text: "> write notes/USAGE.md", tone: "accent" };
  }
}

function resultLines(tool: RelayTool): PreviewLine[] {
  switch (tool) {
    case "read":
      return [
        { text: " 1  import { createSignal } from \"solid-js\";", tone: "muted" },
        { text: " 2  import { render } from \"solid-js/web\";", tone: "muted" },
        { text: " 3  import \"./styles.css\";", tone: "muted" },
        { text: " 4  import App from \"./App\";", tone: "muted" },
        { text: " 5", tone: "muted" },
        { text: " 6  render(() => <App />, root);", tone: "muted" },
      ];
    case "grep":
      return [
        { text: "src/policy.ts:14  readOnly: boolean;", tone: "muted" },
        { text: "src/daemon.ts:193  if (this.readOnly) return blocked(...);", tone: "muted" },
        { text: "2 matches in 2 files", tone: "ok" },
      ];
    case "exec":
      return [
        { text: "cli test: 119 passed (11 files)", tone: "muted" },
        { text: "worker test: 35 passed (7 files)", tone: "muted" },
        { text: "exit 0 · 4.2s", tone: "ok" },
      ];
    case "write":
      return [
        { text: "@@ -12,3 +12,4 @@ notes/USAGE.md", tone: "muted" },
        { text: "  Tools run locally.", tone: "muted" },
        { text: "+ Write and edit files inside workspace roots.", tone: "add" },
        { text: "- No cloud file storage required.", tone: "del" },
      ];
  }
}

function blockedLines(tool: RelayTool): PreviewLine[] {
  return [
    requestLine(tool),
    {
      text: `error: Tool "${tool}" is disabled: daemon is running in read-only mode.`,
      tone: "error",
    },
  ];
}

function previewLines(tool: RelayTool | null, status: RelayStatus): PreviewLine[] {
  if (!tool || status === "idle") {
    return [{ text: "Select a tool to route a call.", tone: "muted" }];
  }
  if (status === "routing") {
    return [requestLine(tool), { text: "awaiting response from Local Machine...", tone: "muted" }];
  }
  if (status === "blocked") return blockedLines(tool);
  return [requestLine(tool), ...resultLines(tool)];
}

function statusText(tool: RelayTool | null, status: RelayStatus, readOnly: boolean): string {
  if (!tool || status === "idle") {
    return readOnly
      ? "Read-only mode armed. Pick read or grep; write and exec will bounce."
      : "Select a tool to route a call from the client to your machine.";
  }
  switch (status) {
    case "routing":
      return `Forwarding ${tool} through Cloudflare Worker and outbound WebSocket.`;
    case "returning":
      return `${tool} finished locally. Returning result to the client.`;
    case "done":
      return `${tool} returned from Local Machine.`;
    case "blocked":
      return `${tool} blocked by --read-only on Local Machine and bounced back.`;
    default:
      return "";
  }
}

function toneClass(tone: PreviewLine["tone"]): string {
  switch (tone) {
    case "muted":
      return "text-ink-secondary";
    case "ok":
      return "text-status-online";
    case "error":
      return "text-status-error";
    case "add":
      return "text-status-online";
    case "del":
      return "text-ink-secondary";
    case "accent":
      return "text-ink-primary";
    default:
      return "text-ink-body";
  }
}

interface RelayViewProps {
  tool: RelayTool | null;
  readOnly: boolean;
  status: RelayStatus;
  progress: number;
}

export function RelayVisualizerView(props: RelayViewProps) {
  let trackEl: HTMLDivElement | undefined;
  const [trackWidth, setTrackWidth] = createSignal(0);

  createEffect(
    () => undefined,
    () => {
      if (!trackEl) return;
      const update = () => setTrackWidth(trackEl?.clientWidth ?? 0);
      update();
      const observer = new ResizeObserver(update);
      observer.observe(trackEl);
      onCleanup(() => observer.disconnect());
    },
  );

  const activeNode = () => {
    if (props.status === "idle") return -1;
    return Math.max(0, Math.min(3, Math.round(props.progress)));
  };
  const showPacket = () =>
    props.status === "routing" || props.status === "returning" || props.status === "blocked";
  const packetX = () => {
    const width = trackWidth();
    return ((Math.max(0, Math.min(3, props.progress)) + 0.5) / 4) * width;
  };
  const packetColor = () => {
    if (props.status === "blocked") return "bg-status-error";
    if (props.status === "returning") return "bg-status-online";
    return "bg-accent";
  };
  const nodeActiveClass = () => {
    if (props.status === "blocked") return "border-status-error/40 bg-status-error-tint";
    if (props.status === "returning" || props.status === "done") {
      return "border-status-online/40 bg-status-online-tint";
    }
    return "border-accent/40 bg-accent-tint";
  };
  const dotActiveClass = () => {
    if (props.status === "blocked") return "border-status-error bg-status-error";
    if (props.status === "returning" || props.status === "done") {
      return "border-status-online bg-status-online";
    }
    return "border-accent bg-accent";
  };
  const lines = () => previewLines(props.tool, props.status);

  return (
    <div class="flex flex-col gap-4">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label="Choose a tool to route" class="flex flex-wrap gap-1.5">
          <For each={TOOLS}>
            {(tool) => {
              const active = () => props.tool === tool;
              return (
                <button
                  type="button"
                  aria-pressed={active() ? "true" : "false"}
                  disabled
                  class={`sb-tactile rounded-[6px] border px-2.5 py-1 font-mono text-mono-sm leading-5 font-medium disabled:cursor-default ${
                    active()
                      ? "border-accent/50 bg-accent-tint text-ink-body"
                      : "border-white/[0.08] bg-[#17171a] text-ink-body hover:text-ink-primary"
                  }`}
                >
                  {tool}
                </button>
              );
            }}
          </For>
        </div>

        <button
          type="button"
          role="switch"
          aria-checked={props.readOnly ? "true" : "false"}
          disabled
          class="sb-tactile inline-flex items-center gap-2 font-mono text-mono-sm leading-5 text-ink-body hover:text-ink-primary disabled:cursor-default"
        >
          <span
            class={`relative inline-flex h-4 w-7 items-center rounded-full border p-0.5 transition-transform ${
              props.readOnly
                ? "border-accent/60 bg-accent-tint"
                : "border-white/[0.12] bg-[#1a1a1d]"
            }`}
            aria-hidden="true"
          >
            <span
              class={`block h-2.5 w-2.5 rounded-full ${
                props.readOnly ? "translate-x-3 bg-accent" : "translate-x-0 bg-ink-secondary"
              }`}
            />
          </span>
          --read-only
        </button>
      </div>

      <div ref={trackEl} class="relative">
        <div class="relative h-7" aria-hidden="true">
          <div class="absolute top-1/2 right-[12.5%] left-[12.5%] h-px -translate-y-1/2 bg-white/[0.08]" />
          <div class="absolute inset-0 grid grid-cols-4">
            <For each={NODES}>
              {(_, index) => (
                <div class="flex items-center justify-center">
                  <span
                    class={`relative z-10 h-2.5 w-2.5 rounded-full border ${
                      activeNode() === index()
                        ? dotActiveClass()
                        : "border-white/[0.12] bg-[#1b1b1e]"
                    }`}
                  />
                </div>
              )}
            </For>
          </div>
          <Show when={showPacket() && trackWidth() > 0}>
            <span
              class={`sb-packet pointer-events-none absolute top-1/2 left-0 z-20 h-2.5 w-2.5 rounded-[2px] ${packetColor()}`}
              style={`transform: translate3d(${packetX() - 5}px, -50%, 0) rotate(45deg)`}
            />
          </Show>
        </div>

        <div class="mt-2 grid grid-cols-4 gap-1.5">
          <For each={NODES}>
            {(node, index) => (
              <div
                class={`flex min-h-[60px] flex-col items-center justify-center gap-0.5 rounded-[6px] border px-1.5 py-2 text-center transition-transform ${
                  activeNode() === index()
                    ? nodeActiveClass()
                    : "border-white/[0.07] bg-[#111114]"
                }`}
              >
                <span class="font-body text-mono-xs leading-4 font-medium text-ink-primary sm:text-mono-sm">
                  {node.label}
                </span>
                <span class="hidden text-mono-xs leading-4 text-ink-secondary sm:block">
                  {node.detail}
                </span>
              </div>
            )}
          </For>
        </div>
      </div>

      <p class="min-h-[20px] text-mono-sm leading-5 text-ink-secondary" aria-live="polite">
        {statusText(props.tool, props.status, props.readOnly)}
      </p>

      <div class="overflow-hidden rounded-[6px] border border-white/[0.07] bg-[#0b0b0d]">
        <div class="flex items-center justify-between border-b border-white/[0.06] px-3 py-1.5 font-mono text-mono-xs leading-4 text-ink-secondary">
          <span>{props.tool ? `${props.tool} preview` : "relay preview"}</span>
          <span>{props.readOnly ? "--read-only" : "read-write"}</span>
        </div>
        <pre class="min-h-[132px] overflow-x-auto px-3.5 py-3 font-mono text-mono-sm leading-5">
          <For each={lines()}>
            {(line) => <div class={toneClass(line.tone)}>{line.text || "\u00a0"}</div>}
          </For>
        </pre>
      </div>
    </div>
  );
}

