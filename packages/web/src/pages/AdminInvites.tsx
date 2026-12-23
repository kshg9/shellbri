import { createSignal, For, onMount, Show } from "solid-js";
import {
  ApiError,
  api,
  providerLabel,
  type AdminInvite,
  type AdminInvitesData,
} from "../api";
import Alert from "../components/Alert";
import { Button } from "../components/Button";
import { Card, CardHeader, CardTitle } from "../components/Card";
import Icon from "../components/Icon";
import PageHeader from "../components/PageHeader";
import Spinner from "../components/Spinner";

function formatShortDate(iso: string | null): string {
  if (!iso) return "never";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export default function AdminInvites() {
  const [data, setData] = createSignal<AdminInvitesData | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [label, setLabel] = createSignal("");
  const [maxUses, setMaxUses] = createSignal("1");
  const [expiresIn, setExpiresIn] = createSignal("7d");
  const [creating, setCreating] = createSignal(false);
  const [busyId, setBusyId] = createSignal<string | null>(null);
  const [copiedId, setCopiedId] = createSignal<string | null>(null);

  const load = async () => {
    try {
      setData(await api<AdminInvitesData>("/api/admin/invites"));
      setError(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        window.location.replace("/login?next=%2Fadmin%2Finvites");
        return;
      }
      setError(err instanceof Error ? err.message : "Could not load invite links.");
    }
  };

  onMount(() => {
    void load();
  });

  const handleCreate = async (event: SubmitEvent) => {
    event.preventDefault();
    if (creating()) return;
    setCreating(true);
    setError(null);
    try {
      const parsedUses = maxUses() === "unlimited" ? "unlimited" : Number.parseInt(maxUses(), 10);
      await api("/api/admin/invites", {
        method: "POST",
        body: JSON.stringify({
          label: label().trim(),
          maxUses: parsedUses,
          expiresIn: expiresIn(),
        }),
      });
      setLabel("");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create invite link.");
    } finally {
      setCreating(false);
    }
  };

  const handleRevokeInvite = async (id: string) => {
    if (busyId()) return;
    setBusyId(id);
    setError(null);
    try {
      await api(`/api/admin/invites/${encodeURIComponent(id)}/revoke`, { method: "POST" });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not revoke invite.");
    } finally {
      setBusyId(null);
    }
  };

  const handleRevokeUser = async (id: string, login: string) => {
    if (busyId()) return;
    if (
      !window.confirm(
        `Remove ${login}? Their console sessions, paired devices, and MCP tokens will stop working immediately.`,
      )
    ) {
      return;
    }
    setBusyId(`user:${id}`);
    setError(null);
    try {
      await api(`/api/admin/users/${encodeURIComponent(id)}/revoke`, { method: "POST" });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove user.");
    } finally {
      setBusyId(null);
    }
  };

  const copyUrl = async (invite: AdminInvite, origin: string) => {
    if (!invite.token) return;
    const url = `${origin}/invite/${invite.token}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(invite.id);
      setTimeout(() => {
        if (copiedId() === invite.id) setCopiedId(null);
      }, 1600);
    } catch {
      setError("Could not copy link to clipboard.");
    }
  };

  const activeCount = () => data()?.invites.filter((i) => i.status === "active").length ?? 0;
  const redeemedCount = () => data()?.invites.filter((i) => i.status === "redeemed").length ?? 0;

  return (
    <div class="flex flex-col gap-8">
      <div class="flex flex-col gap-2">
        <PageHeader eyebrow="Admin · Access Control" title="Invite links" />
        <p class="max-w-prose text-pretty text-sm leading-6 text-on-surface-variant">
          Generate single-use or time-limited invite links for friends to join this hosted instance.
        </p>
      </div>

      <Show
        when={data()}
        fallback={
          <Show
            when={error()}
            fallback={
              <div class="flex justify-center py-12">
                <Spinner class="h-6 w-6" />
              </div>
            }
          >
            {(message) => <Alert tone="error">{message()}</Alert>}
          </Show>
        }
      >
        {(current) => (
          <>
            <Show when={error()}>
              {(message) => <Alert tone="error">{message()}</Alert>}
            </Show>

            <form onSubmit={(e) => void handleCreate(e)}>
              <Card>
                <div class="flex items-center justify-between gap-4">
                  <CardTitle>Create invite link</CardTitle>
                  <span class="font-mono text-[13px] leading-5 font-medium tracking-[0.4px] text-outline">
                    GitHub OAuth gate
                  </span>
                </div>

                <div class="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <label class="flex flex-col gap-1.5">
                    <span class="font-body text-sm font-medium text-on-surface-variant">Label</span>
                    <input
                      type="text"
                      maxLength={120}
                      placeholder="e.g. Alex — Laptop"
                      value={label()}
                      onInput={(e) => setLabel(e.currentTarget.value)}
                      class="w-full rounded border border-outline-variant bg-surface-lowest px-3 py-2 font-body text-sm text-on-surface placeholder:text-outline focus:border-on-surface focus:outline-none"
                    />
                  </label>

                  <label class="flex flex-col gap-1.5">
                    <span class="font-body text-sm font-medium text-on-surface-variant">
                      Max uses
                    </span>
                    <select
                      value={maxUses()}
                      onChange={(e) => setMaxUses(e.currentTarget.value)}
                      class="w-full rounded border border-outline-variant bg-surface-lowest px-3 py-2 font-mono text-sm text-on-surface focus:border-on-surface focus:outline-none"
                    >
                      <option value="1">1 use (single-use)</option>
                      <option value="5">5 uses</option>
                      <option value="10">10 uses</option>
                      <option value="unlimited">Unlimited</option>
                    </select>
                  </label>

                  <label class="flex flex-col gap-1.5">
                    <span class="font-body text-sm font-medium text-on-surface-variant">
                      Expires in
                    </span>
                    <select
                      value={expiresIn()}
                      onChange={(e) => setExpiresIn(e.currentTarget.value)}
                      class="w-full rounded border border-outline-variant bg-surface-lowest px-3 py-2 font-mono text-sm text-on-surface focus:border-on-surface focus:outline-none"
                    >
                      <option value="7d">7 days</option>
                      <option value="24h">24 hours</option>
                    </select>
                  </label>
                </div>

                <footer class="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <span class="text-sm leading-6 text-outline">
                    Recipients sign in, then pair their own devices via the CLI.
                  </span>
                  <Button type="submit" variant="primary" size="md" disabled={creating()}>
                    {creating() ? "Generating..." : "Generate invite link"}
                  </Button>
                </footer>
              </Card>
            </form>

            <Card>
              <header class="flex items-center justify-between gap-4">
                <CardTitle>Issued links</CardTitle>
                <span class="font-mono text-[13px] leading-5 font-medium tracking-[0.4px] text-outline tabular-nums">
                  {activeCount()} active · {redeemedCount()} redeemed
                </span>
              </header>

              <Show
                when={current().invites.length > 0}
                fallback={
                  <p class="py-4 text-center text-sm leading-6 text-outline">
                    No invite links yet. Generate one above to invite a friend.
                  </p>
                }
              >
                <div class="divide-y divide-outline-variant rounded border border-outline-variant bg-surface-lowest">
                  <For each={current().invites}>
                    {(invite) => {
                      const isActive = () => invite.status === "active";
                      const capLabel = () =>
                        invite.maxUses === null ? "unlimited" : String(invite.maxUses);
                      return (
                        <div class="flex flex-col justify-between gap-4 p-4 sm:flex-row sm:items-center">
                          <div class="flex min-w-0 flex-col gap-1">
                            <div class="flex flex-wrap items-center gap-2">
                              <span
                                class={`font-body text-[17px] font-medium leading-6 ${
                                  isActive() ? "text-on-surface" : "text-on-surface-variant"
                                }`}
                              >
                                {invite.label}
                              </span>
                              <span
                                role="status"
                                class={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-xs ${
                                  isActive()
                                    ? "border-outline-variant bg-surface-container text-on-surface"
                                    : "border-outline-variant bg-surface-low text-outline"
                                }`}
                              >
                                <span
                                  class={`h-1.5 w-1.5 rounded-full ${
                                    isActive() ? "bg-success" : "bg-outline"
                                  }`}
                                  aria-hidden="true"
                                />
                                {isActive() ? "Active" : "Redeemed"}
                              </span>
                            </div>

                            <Show when={invite.token}>
                              {(tok) => (
                                <p class="break-all font-mono text-sm text-on-surface-variant">
                                  {`${current().origin}/invite/${tok()}`}
                                </p>
                              )}
                            </Show>

                            <p class="font-mono text-[13px] leading-5 font-medium tracking-[0.4px] text-outline tabular-nums">
                              {invite.uses} / {capLabel()} used ·{" "}
                              {isActive()
                                ? `expires ${formatShortDate(invite.expiresAt)}`
                                : `redeemed ${formatShortDate(invite.usedAt)}`}
                            </p>
                          </div>

                          <div class="flex shrink-0 items-center gap-2">
                            <Show when={isActive() && invite.token}>
                              <Button
                                variant="secondary"
                                size="md"
                                onClick={() => void copyUrl(invite, current().origin)}
                              >
                                <Icon name="copy" class="h-4 w-4" />
                                {copiedId() === invite.id ? "Copied" : "Copy"}
                              </Button>
                            </Show>
                            <Button
                              variant={isActive() ? "destructive" : "secondary"}
                              size="md"
                              disabled={busyId() === invite.id}
                              onClick={() => void handleRevokeInvite(invite.id)}
                            >
                              {isActive() ? "Revoke" : "Remove"}
                            </Button>
                          </div>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </Card>

            <Card>
              <CardHeader>
                <div class="flex items-center justify-between gap-4">
                  <CardTitle>Registered users</CardTitle>
                  <span class="font-mono text-[13px] leading-5 font-medium tracking-[0.4px] text-outline tabular-nums">
                    {current().users.length}
                    {current().maxUsers ? ` / ${current().maxUsers}` : ""} users
                  </span>
                </div>
              </CardHeader>

              <div class="divide-y divide-outline-variant rounded border border-outline-variant bg-surface-lowest">
                <For each={current().users}>
                  {(u) => {
                    const isSelf = () => u.id === current().user.id;
                    return (
                      <div class="flex flex-col justify-between gap-3 p-4 sm:flex-row sm:items-center">
                        <div class="flex min-w-0 flex-col gap-0.5">
                          <div class="flex items-center gap-2">
                            <span class="font-body text-[16px] font-medium text-on-surface">
                              {u.login}
                            </span>
                            <span class="font-mono text-xs text-outline">
                              {providerLabel(u.provider)}
                            </span>
                            <Show when={isSelf()}>
                              <span class="rounded-full border border-outline-variant bg-surface-container px-2 py-0.5 font-mono text-xs text-on-surface-variant">
                                Owner
                              </span>
                            </Show>
                          </div>
                          <p class="font-mono text-[13px] leading-5 font-medium tracking-[0.4px] text-outline tabular-nums">
                            {u.email ? `${u.email} · ` : ""}joined {formatShortDate(u.createdAt)}
                          </p>
                        </div>
                        <Show when={!isSelf()}>
                          <Button
                            variant="destructive"
                            size="md"
                            disabled={busyId() === `user:${u.id}`}
                            onClick={() => void handleRevokeUser(u.id, u.login)}
                          >
                            Revoke access
                          </Button>
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </div>
            </Card>
          </>
        )}
      </Show>
    </div>
  );
}
