import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import { RollingNumber } from "../components/RollingNumber";
import { ApiError, api, formatDate, providerLabel, type SessionInfo } from "../api";
import Alert from "../components/Alert";
import { Button } from "../components/Button";
import { Card, CardDescription, CardHeader, CardTitle } from "../components/Card";
import CodeField from "../components/CodeField";
import Icon from "../components/Icon";
import PageHeader from "../components/PageHeader";
import Spinner from "../components/Spinner";
import StatusPill from "../components/StatusPill";
import { useReducedMotion } from "../lib/craft";

interface Portal {
  id: string;
  name: string;
  workspaceRoot: string;
  online: boolean;
  lastSeenAt: string | null;
}

interface Device {
  id: string;
  name: string;
  platform: string;
  createdAt: string;
  online: boolean;
  lastSeenAt: string | null;
  portals?: Portal[];
}

export default function Console(props: { session: SessionInfo | null }) {
  const reduced = useReducedMotion();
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

  createEffect(
    () => undefined,
    () => {
      void load();
      const timer = setInterval(() => void load(), 5000);
      onCleanup(() => clearInterval(timer));
    },
  );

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

  const onlineCount = () => devices().filter((device) => device.online).length;
  const mcpUrl = () => props.session?.mcpUrl ?? "";
  const origin = () => {
    try {
      return new URL(mcpUrl()).origin;
    } catch {
      return window.location.origin;
    }
  };
  const connectCommand = () => `npx @shellbri/cli connect --url ${origin()}`;
  const eyebrow = () => {
    const user = props.session?.user;
    return user ? `Signed in as ${user.login} via ${providerLabel(user.provider)}` : undefined;
  };

  return (
    <div class="flex flex-col gap-6">
      <PageHeader
        eyebrow={eyebrow()}
        title="Devices"
        actions={
          <Button variant="primary" size="md" onClick={() => void load()}>
            <Icon name="refresh" class="h-4 w-4 text-ink-secondary" />
            Refresh
          </Button>
        }
      />

      <Show when={error()}>
        <Alert tone="error">{error()}</Alert>
      </Show>

      <Card aria-label="Connect an MCP client">
        <CardHeader>
          <CardTitle>Connect an MCP client</CardTitle>
          <CardDescription>
            Add this URL as an MCP connector. Sign-in happens in your browser; you do not need a
            client ID or client secret.
          </CardDescription>
        </CardHeader>
        <CodeField value={mcpUrl()} label="MCP connector URL" />
      </Card>

      <Card aria-label="Add a device">
        <CardHeader>
          <CardTitle>Add a device</CardTitle>
          <CardDescription>
            Run this on the machine you want to connect. Confirm the 8-character code in the
            browser while signed in.
          </CardDescription>
        </CardHeader>
        <CodeField value={connectCommand()} label="CLI connect command" />
        <CardDescription>
          The CLI keeps the device connected in the terminal. Run{" "}
          <span class="font-mono text-mono-sm text-ink-body">npx @shellbri/cli daemon</span> to
          reconnect later without re-pairing.
        </CardDescription>
      </Card>

      <article
        aria-label="Paired devices"
        class="overflow-hidden rounded-md border border-border bg-surface-elevated"
      >
        <header class="flex items-center justify-between gap-4 border-b border-border px-6 py-4">
          <div class="flex min-w-0 items-center gap-2">
            <CardTitle>Paired devices</CardTitle>
            <span class="inline-flex items-center rounded-sm border border-border bg-surface-card px-2 py-0.5 font-mono text-mono-sm text-ink-secondary tabular-nums">
              <RollingNumber value={onlineCount()} animated={!reduced()} duration={420} />
              <span class="ml-1">online</span>
              <span class="mx-1" aria-hidden="true">
                ·
              </span>
              <RollingNumber value={devices().length} animated={!reduced()} duration={420} />
              <span class="ml-1">paired</span>
            </span>
          </div>
          <Show when={devices().length > 0}>
            <button
              type="button"
              class="shrink-0 rounded-sm font-label text-label-md text-ink-secondary transition-colors duration-[120ms] ease-out hover:text-ink-primary active:scale-[0.98] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent disabled:pointer-events-none disabled:opacity-50"
              disabled={busy() !== null}
              onClick={() => void revokeAll()}
            >
              Revoke all
            </button>
          </Show>
        </header>

        <Show
          when={!loading()}
          fallback={
            <div class="flex justify-center py-8">
              <Spinner />
            </div>
          }
        >
          <Show
            when={devices().length > 0}
            fallback={
              <p class="px-6 py-8 text-center font-body text-body-sm text-ink-secondary">
                No devices paired yet.
              </p>
            }
          >
            <div class="divide-y divide-border">
              <For each={devices()}>
                {(device) => (
                  <div class="flex flex-col gap-3 px-6 py-4">
                    <div class="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
                      <div class="flex min-w-0 flex-col gap-1">
                        <div class="flex items-center gap-2">
                          <span class="truncate font-label text-label-md text-ink-primary">
                            {device.name}
                          </span>
                          <StatusPill online={device.online} />
                        </div>
                        <p class="font-mono text-mono-sm text-ink-secondary tabular-nums">
                          {device.platform} · paired {formatDate(device.createdAt)} ·{" "}
                          {device.online
                            ? "Daemon connected"
                            : `Last seen ${formatDate(device.lastSeenAt)}`}
                        </p>
                      </div>
                      <Button
                        variant="primary"
                        size="md"
                        class="h-9 shrink-0 self-start sm:self-center"
                        disabled={busy() === device.id}
                        onClick={() => void revoke(device.id)}
                      >
                        {busy() === device.id ? "Removing..." : "Remove"}
                      </Button>
                    </div>
                    <Show when={(device.portals?.length ?? 0) > 0}>
                      <div class="ml-2 flex flex-col border-l border-border pl-4">
                        <div class="divide-y divide-border overflow-hidden rounded-sm border border-border bg-surface-recessed">
                          <For each={device.portals}>
                            {(portal) => (
                              <div class="flex flex-col gap-2 px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between">
                                <div class="flex min-w-0 items-center gap-2">
                                  <span class="shrink-0 truncate font-label text-label-md text-ink-primary">
                                    {portal.name}
                                  </span>
                                  <StatusPill online={portal.online} />
                                </div>
                                <div class="flex min-w-0 items-center gap-2 font-mono text-mono-sm text-ink-secondary tabular-nums">
                                  <span class="truncate text-ink-body">
                                    {portal.workspaceRoot || portal.id}
                                  </span>
                                  <span aria-hidden="true">·</span>
                                  <span class="shrink-0">
                                    {portal.online
                                      ? "Active now"
                                      : portal.lastSeenAt
                                        ? `Last seen ${formatDate(portal.lastSeenAt)}`
                                        : "Offline"}
                                  </span>
                                </div>
                              </div>
                            )}
                          </For>
                        </div>
                      </div>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </Show>
      </article>
    </div>
  );
}
