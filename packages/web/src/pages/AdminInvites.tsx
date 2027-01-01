import { createEffect, createSignal, For, Show } from "solid-js";
import {
  ApiError,
  api,
  providerLabel,
  type AdminInvite,
  type AdminInvitesData,
} from "../api";
import Alert from "../components/Alert";
import { Button } from "../components/Button";
import { Card, CardTitle } from "../components/Card";
import Icon from "../components/Icon";
import PageHeader from "../components/PageHeader";
import Spinner from "../components/Spinner";
import { useCopyFeedback } from "../lib/clipboard";

const FIELD_BASE_CLASS =
  "h-10 w-full rounded-[6px] border border-border bg-surface-recessed px-4 text-ink-primary transition-colors duration-[120ms] ease-out focus:border-ink-secondary focus:outline-none";
const INPUT_CLASS = `${FIELD_BASE_CLASS} font-body text-body-md placeholder:text-ink-secondary`;
const SELECT_CLASS = `${FIELD_BASE_CLASS} font-mono text-mono-md`;
const FIELD_LABEL_CLASS = "font-label text-label-sm text-ink-body";
const TABLE_HEADING_CLASS =
  "px-6 py-2 font-mono text-mono-xs uppercase text-ink-secondary";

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
  const { copied: copiedId, copy } = useCopyFeedback<string>();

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

  createEffect(
    () => undefined,
    () => {
      void load();
    },
  );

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
    const ok = await copy(`${origin}/invite/${invite.token}`, invite.id);
    if (!ok) setError("Could not copy link to clipboard.");
  };

  const activeCount = () => data()?.invites.filter((i) => i.status === "active").length ?? 0;
  const redeemedCount = () => data()?.invites.filter((i) => i.status === "redeemed").length ?? 0;

  return (
    <div class="flex flex-col gap-6">
      <PageHeader
        eyebrow="Admin · Access Control"
        title="Invite links"
        description="Generate single-use or time-limited invite links for friends to join this hosted instance."
      />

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

            <Card>
              <header class="flex items-baseline justify-between gap-4">
                <CardTitle>Create invite link</CardTitle>
                <span class="font-mono text-mono-sm text-ink-secondary">GitHub OAuth gate</span>
              </header>
              <form class="flex flex-col gap-4" onSubmit={(e) => void handleCreate(e)}>
                <div class="grid grid-cols-1 gap-4 md:grid-cols-3">
                  <label class="flex flex-col gap-2">
                    <span class={FIELD_LABEL_CLASS}>Label</span>
                    <input
                      type="text"
                      maxlength={120}
                      placeholder="e.g. Alex · Laptop"
                      value={label()}
                      onInput={(e) => setLabel(e.currentTarget.value)}
                      class={INPUT_CLASS}
                    />
                  </label>
                  <label class="flex flex-col gap-2">
                    <span class={FIELD_LABEL_CLASS}>Max uses</span>
                    <select
                      value={maxUses()}
                      onChange={(e) => setMaxUses(e.currentTarget.value)}
                      class={SELECT_CLASS}
                    >
                      <option value="1">1 use (single-use)</option>
                      <option value="5">5 uses</option>
                      <option value="10">10 uses</option>
                      <option value="unlimited">Unlimited</option>
                    </select>
                  </label>
                  <label class="flex flex-col gap-2">
                    <span class={FIELD_LABEL_CLASS}>Expires in</span>
                    <select
                      value={expiresIn()}
                      onChange={(e) => setExpiresIn(e.currentTarget.value)}
                      class={SELECT_CLASS}
                    >
                      <option value="7d">7 days</option>
                      <option value="24h">24 hours</option>
                    </select>
                  </label>
                </div>
                <footer class="flex flex-col justify-between gap-4 pt-1 sm:flex-row sm:items-center">
                  <p class="font-body text-body-sm text-ink-secondary">
                    Recipients sign in, then pair their own devices via the CLI.
                  </p>
                  <Button
                    type="submit"
                    variant="primary"
                    size="md"
                    disabled={creating()}
                    class="shrink-0"
                  >
                    {creating() ? "Generating..." : "Generate invite link"}
                  </Button>
                </footer>
              </form>
            </Card>

            <article class="overflow-hidden rounded-md border border-border bg-surface-elevated">
              <header class="flex items-baseline justify-between gap-4 border-b border-border px-6 py-4">
                <CardTitle>Issued links</CardTitle>
                <span class="font-mono text-mono-sm text-ink-secondary tabular-nums">
                  {activeCount()} active · {redeemedCount()} redeemed
                </span>
              </header>

              <Show
                when={current().invites.length > 0}
                fallback={
                  <div class="px-6 py-8 text-center">
                    <p class="font-body text-body-sm text-ink-secondary">
                      No invite links yet. Generate one above to invite a friend.
                    </p>
                  </div>
                }
              >
                <div class="divide-y divide-border">
                  <For each={current().invites}>
                    {(invite) => {
                      const isActive = () => invite.status === "active";
                      const capLabel = () =>
                        invite.maxUses === null ? "unlimited" : String(invite.maxUses);
                      return (
                        <div class="flex flex-col justify-between gap-4 px-6 py-4 sm:flex-row sm:items-center">
                          <div class="flex min-w-0 flex-col gap-1">
                            <div class="flex flex-wrap items-center gap-2">
                              <span
                                class={`font-label text-label-md ${
                                  isActive() ? "text-ink-primary" : "text-ink-secondary"
                                }`}
                              >
                                {invite.label}
                              </span>
                              <span
                                role="status"
                                class="inline-flex items-center gap-1.5 rounded-sm border border-border bg-surface-card px-2 py-0.5 font-mono text-mono-xs text-ink-secondary"
                              >
                                <span
                                  class={`h-1.5 w-1.5 rounded-full ${
                                    isActive() ? "bg-status-online" : "bg-ink-dim"
                                  }`}
                                  aria-hidden="true"
                                />
                                {isActive() ? "Active" : "Redeemed"}
                              </span>
                            </div>

                            <Show when={invite.token}>
                              {(tok) => (
                                <p class="break-all font-mono text-mono-sm text-ink-secondary">
                                  {`${current().origin}/invite/${tok()}`}
                                </p>
                              )}
                            </Show>

                            <p class="font-mono text-mono-sm text-ink-secondary tabular-nums">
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
                                size="sm"
                                class="w-[6.5rem]"
                                onClick={() => void copyUrl(invite, current().origin)}
                              >
                                <Icon
                                  name={copiedId() === invite.id ? "check" : "copy"}
                                  class="h-3.5 w-3.5"
                                />
                                {copiedId() === invite.id ? "Copied" : "Copy"}
                              </Button>
                            </Show>
                            <Button
                              variant={isActive() ? "destructive" : "secondary"}
                              size="sm"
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
            </article>

            <article class="overflow-hidden rounded-md border border-border bg-surface-elevated">
              <header class="flex items-baseline justify-between gap-4 border-b border-border px-6 py-4">
                <CardTitle>Registered users</CardTitle>
                <span class="font-mono text-mono-sm text-ink-secondary tabular-nums">
                  {current().users.length}
                  {current().maxUsers ? ` / ${current().maxUsers}` : ""} users
                </span>
              </header>

              <div class="overflow-x-auto">
                <table class="w-full min-w-[640px] border-collapse text-left">
                  <thead>
                    <tr class="border-b border-border">
                      <th class={TABLE_HEADING_CLASS}>GitHub login</th>
                      <th class={TABLE_HEADING_CLASS}>Email</th>
                      <th class={TABLE_HEADING_CLASS}>Joined</th>
                      <th class={`${TABLE_HEADING_CLASS} text-right`}>Role</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-border">
                    <For each={current().users}>
                      {(u) => {
                        const isSelf = () =>
                          u.login === current().user.login && u.provider === current().user.provider;
                        return (
                          <tr class="transition-colors duration-[120ms] ease-out hover:bg-surface-card">
                            <td class="px-6 py-4">
                              <div class="flex items-center gap-2">
                                <span class="font-label text-label-md text-ink-primary">
                                  {u.login}
                                </span>
                                <span class="font-mono text-mono-sm text-ink-secondary">
                                  {providerLabel(u.provider)}
                                </span>
                              </div>
                            </td>
                            <td class="px-6 py-4 font-mono text-mono-sm text-ink-secondary">
                              {u.email ?? "—"}
                            </td>
                            <td class="px-6 py-4 font-mono text-mono-sm tabular-nums text-ink-secondary">
                              {formatShortDate(u.createdAt)}
                            </td>
                            <td class="px-6 py-4 text-right">
                              <Show
                                when={isSelf()}
                                fallback={
                                  <Button
                                    variant="destructive"
                                    size="sm"
                                    disabled={busyId() === `user:${u.id}`}
                                    onClick={() => void handleRevokeUser(u.id, u.login)}
                                  >
                                    {busyId() === `user:${u.id}` ? "Removing..." : "Remove access"}
                                  </Button>
                                }
                              >
                                <span class="inline-flex items-center rounded-sm border border-border bg-surface-card px-2 py-0.5 font-mono text-mono-xs uppercase text-ink-secondary">
                                  Owner
                                </span>
                              </Show>
                            </td>
                          </tr>
                        );
                      }}
                    </For>
                  </tbody>
                </table>
              </div>
            </article>
          </>
        )}
      </Show>
    </div>
  );
}
