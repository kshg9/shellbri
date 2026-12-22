import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { ApiError, api, formatDate, providerLabel, type SessionInfo } from "../api";
import Alert from "../components/Alert";
import { Button } from "../components/Button";
import { Card, CardDescription, CardHeader, CardTitle } from "../components/Card";
import CodeField from "../components/CodeField";
import Icon from "../components/Icon";
import PageHeader from "../components/PageHeader";
import Spinner from "../components/Spinner";
import StatusPill from "../components/StatusPill";

interface Device {
  id: string;
  name: string;
  platform: string;
  createdAt: string;
  online: boolean;
  lastSeenAt: string | null;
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
  const eyebrow = () => {
    const user = props.session?.user;
    return user ? `Signed in as ${user.login} via ${providerLabel(user.provider)}` : undefined;
  };

  return (
    <div class="flex flex-col gap-8">
      <PageHeader
        eyebrow={eyebrow()}
        title="Devices"
        actions={
          <Button variant="secondary" size="md" onClick={() => void load()}>
            <Icon name="refresh" />
            Refresh
          </Button>
        }
      />

      <Show when={error()}>
        <Alert tone="error">{error()}</Alert>
      </Show>

      <section aria-label="Connect an MCP client">
        <Card>
          <CardHeader>
            <CardTitle>Connect an MCP client</CardTitle>
            <CardDescription>
              Add this URL as an MCP connector. Sign-in happens in your browser; you do not need a
              client ID or client secret.
            </CardDescription>
          </CardHeader>
          <CodeField value={mcpUrl()} label="MCP connector URL" />
        </Card>
      </section>

      <section aria-label="Add a device">
        <Card>
          <CardHeader>
            <CardTitle>Add a device</CardTitle>
            <CardDescription>
              Run this on the machine you want to connect. Confirm the 8-character code in the
              browser while signed in.
            </CardDescription>
          </CardHeader>
          <CodeField value={connectCommand()} label="shellbri connect command" />
          <p class="text-pretty text-sm leading-6 text-outline">
            The CLI keeps the device connected in the terminal. Run{" "}
            <code class="font-mono text-on-surface-variant">npx @shellbri/cli daemon</code> to
            reconnect later without re-pairing.
          </p>
        </Card>
      </section>

      <section aria-label="Paired devices">
        <Card>
          <header class="flex items-center justify-between gap-4">
            <CardTitle>Paired devices</CardTitle>
            <Show when={devices().length > 0}>
              <button
                type="button"
                class="font-body text-sm font-medium leading-5 tracking-[0.1px] text-error transition-colors duration-150 hover:text-on-error-container disabled:pointer-events-none disabled:opacity-50"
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
              <div class="flex justify-center py-6">
                <Spinner />
              </div>
            }
          >
            <Show
              when={devices().length > 0}
              fallback={
                <p class="py-4 text-center text-sm leading-6 text-outline">
                  No devices paired yet.
                </p>
              }
            >
              <div class="flex flex-col gap-3">
                <For each={devices()}>
                  {(device) => (
                    <div class="flex flex-col justify-between gap-4 rounded border border-outline-variant bg-surface-lowest p-4 sm:flex-row sm:items-center">
                      <div class="flex min-w-0 flex-col gap-1">
                        <div class="flex items-center gap-2">
                          <h3 class="truncate font-body text-[17px] font-medium leading-6 text-on-surface">
                            {device.name}
                          </h3>
                          <StatusPill online={device.online} />
                        </div>
                        <p class="font-mono text-[13px] leading-5 font-medium tracking-[0.4px] text-outline tabular-nums">
                          {device.platform} · paired {formatDate(device.createdAt)}
                        </p>
                        <p class="font-mono text-[13px] leading-5 font-medium tracking-[0.4px] text-outline tabular-nums">
                          {device.online
                            ? "Daemon connected"
                            : `Last seen ${formatDate(device.lastSeenAt)}`}
                        </p>
                      </div>
                      <Button
                        variant="destructive"
                        size="md"
                        class="shrink-0 self-start sm:self-center"
                        disabled={busy() === device.id}
                        onClick={() => void revoke(device.id)}
                      >
                        {busy() === device.id ? "Removing..." : "Remove"}
                      </Button>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </Show>
        </Card>
      </section>
    </div>
  );
}
