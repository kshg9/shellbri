import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { ApiError, api, formatDate, providerLabel, type SessionInfo } from "../api";

interface Device {
  id: string;
  name: string;
  platform: string;
  createdAt: string;
  online: boolean;
  lastSeenAt: string | null;
}

function CopyButton(props: { text: string }) {
  const [copied, setCopied] = createSignal(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(props.text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable on insecure origins.
    }
  };
  return (
    <button class="btn btn-ghost btn-xs" onClick={() => void copy()}>
      {copied() ? "Copied" : "Copy"}
    </button>
  );
}

function CodeBlock(props: { text: string }) {
  return (
    <div class="flex items-start justify-between gap-3 rounded-box bg-base-200 p-3">
      <code class="break-all font-mono text-sm">{props.text}</code>
      <CopyButton text={props.text} />
    </div>
  );
}

export default function Console(props: { session: SessionInfo | null }) {
  const [devices, setDevices] = createSignal<Device[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal<string | null>(null);

  const load = async () => {
    try {
      const data = await api<{ devices: Device[] }>("/api/devices");
      setDevices(data.devices);
      setError(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        window.location.replace("/login?next=/console");
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to load devices.");
    } finally {
      setLoading(false);
    }
  };

  onMount(() => {
    void load();
    const timer = setInterval(() => void load(), 5000);
    onCleanup(() => clearInterval(timer));
  });

  const revoke = async (id: string) => {
    setBusy(id);
    try {
      await api(`/api/devices/${encodeURIComponent(id)}/revoke`, { method: "POST" });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to remove device.");
    } finally {
      setBusy(null);
    }
  };

  const revokeAll = async () => {
    if (!window.confirm("Revoke every paired device? Their daemons will disconnect.")) return;
    setBusy("all");
    try {
      await api("/api/devices/revoke-all", { method: "POST" });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to revoke devices.");
    } finally {
      setBusy(null);
    }
  };

  const mcpUrl = () => props.session?.mcpUrl ?? "";
  const origin = () => {
    try {
      return new URL(mcpUrl()).origin;
    } catch {
      return window.location.origin;
    }
  };
  const connectCommand = () => `npx @shellbri/cli connect --url ${origin()}`;

  return (
    <div class="space-y-6">
      <div class="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 class="text-2xl font-bold">Devices</h1>
          <Show when={props.session?.user}>
            {(user) => (
              <p class="text-sm text-base-content/70">
                Signed in as <span class="font-medium">{user().login}</span> via{" "}
                {providerLabel(user().provider)}
              </p>
            )}
          </Show>
        </div>
        <button class="btn btn-ghost btn-sm" onClick={() => void load()}>
          Refresh
        </button>
      </div>

      <Show when={error()}>
        <div class="alert alert-error text-sm">{error()}</div>
      </Show>

      <div class="card bg-base-100 shadow-sm">
        <div class="card-body gap-3">
          <h2 class="card-title text-base">Connect an MCP client</h2>
          <p class="text-sm text-base-content/70">
            Add this URL as an MCP connector. Sign-in happens in your browser; you do not need a
            client ID or client secret.
          </p>
          <CodeBlock text={mcpUrl()} />
        </div>
      </div>

      <div class="card bg-base-100 shadow-sm">
        <div class="card-body gap-3">
          <h2 class="card-title text-base">Add a device</h2>
          <p class="text-sm text-base-content/70">
            Run this on the machine you want to connect. Confirm the 8-character code in the
            browser while signed in.
          </p>
          <CodeBlock text={connectCommand()} />
          <p class="text-xs text-base-content/60">
            The CLI keeps the device connected in the terminal. Run{" "}
            <code class="font-mono">npx @shellbri/cli daemon</code> to reconnect later without
            re-pairing.
          </p>
        </div>
      </div>

      <div class="card bg-base-100 shadow-sm">
        <div class="card-body gap-3">
          <div class="flex items-center justify-between">
            <h2 class="card-title text-base">Paired devices</h2>
            <Show when={devices().length > 0}>
              <button
                class="btn btn-ghost btn-xs text-error"
                disabled={busy() !== null}
                onClick={() => void revokeAll()}
              >
                Revoke all
              </button>
            </Show>
          </div>

          <Show
            when={!loading()}
            fallback={
              <div class="flex justify-center py-6">
                <span class="loading loading-spinner" />
              </div>
            }
          >
            <Show
              when={devices().length > 0}
              fallback={
                <p class="py-4 text-center text-sm text-base-content/60">
                  No devices paired yet.
                </p>
              }
            >
              <div class="flex flex-col gap-2">
                <For each={devices()}>
                  {(device) => (
                    <div class="flex flex-wrap items-center justify-between gap-3 rounded-box border border-base-300 p-3">
                      <div class="min-w-0">
                        <div class="flex items-center gap-2">
                          <h3 class="truncate font-medium">{device.name}</h3>
                          <span
                            class={`badge badge-sm ${device.online ? "badge-success" : "badge-ghost"}`}
                          >
                            {device.online ? "online" : "offline"}
                          </span>
                        </div>
                        <p class="text-xs text-base-content/60">
                          {device.platform} · paired {formatDate(device.createdAt)}
                        </p>
                        <p class="text-xs text-base-content/60">
                          {device.online
                            ? "Daemon connected"
                            : `Last seen ${formatDate(device.lastSeenAt)}`}
                        </p>
                      </div>
                      <button
                        class="btn btn-outline btn-error btn-xs"
                        disabled={busy() === device.id}
                        onClick={() => void revoke(device.id)}
                      >
                        {busy() === device.id ? "Removing..." : "Remove"}
                      </button>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </Show>
        </div>
      </div>
    </div>
  );
}
