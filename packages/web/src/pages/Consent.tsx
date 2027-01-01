import { createEffect, createSignal, For, Show } from "solid-js";
import { api, providerLabel } from "../api";
import AuthFrame from "../components/AuthFrame";
import { Button } from "../components/Button";
import Icon from "../components/Icon";
import Spinner from "../components/Spinner";
import StatusBanner from "../components/StatusBanner";

export interface ConsentInfo {
  handle: string;
  clientName: string;
  clientDomain: string | null;
  redirectHost: string;
  redirectIsLoopback: boolean;
  scope: string[];
  user: { login: string; provider: string } | null;
  providers: string[];
}

export function ConsentView(props: {
  info: ConsentInfo | null;
  selected: string[];
  error: string | null;
  busy: boolean;
  onToggleScope: (scope: string) => void;
  onDecide: (decision: string) => void;
  onSwitchAccount?: () => void;
}) {
  const title = () => {
    if (props.info) return `Authorize ${props.info.clientName}`;
    if (props.error) return "Authorization error";
    return "Authorize";
  };

  const meta = () => {
    const info = props.info;
    if (!info) return "OAuth 2.1 · shellbri";
    return (
      <>
        <span class="font-mono text-ink-body">{info.user?.login ?? "not signed in"}</span>
        <span class="mx-1.5 text-ink-dim" aria-hidden="true">
          ·
        </span>
        <span>{info.clientDomain ?? info.redirectHost}</span>
      </>
    );
  };

  return (
    <AuthFrame title={title()} meta={meta()}>
      <Show
        when={props.info}
        fallback={
          <Show
            when={props.error}
            fallback={
              <div class="flex min-h-[38px] items-center py-2">
                <Spinner class="h-5 w-5" />
              </div>
            }
          >
            {(message) => (
              <>
                <StatusBanner tone="error" title="Could not continue">
                  {message()}
                </StatusBanner>
                <p class="mt-3 text-ui leading-snug text-ink-secondary">
                  Close this tab and start again from your app.
                </p>
                <div class="mt-4 flex items-center text-ui text-ink-secondary">
                  <a href="/" class="transition-colors hover:text-ink-primary">
                    Back to overview
                  </a>
                </div>
              </>
            )}
          </Show>
        }
      >
        {(current) => (
          <>
            <div class="w-full divide-y divide-border rounded-[6px] border border-border bg-surface">
              <div class="flex items-start gap-3 px-3.5 py-3">
                <span class="mt-0.5 shrink-0 rounded-sm border border-border bg-surface-elevated px-1.5 py-0.5 font-mono text-micro uppercase text-ink-primary">
                  mcp
                </span>
                <div class="min-w-0 text-ui leading-snug text-ink-body">
                  <p>Execute remote shell tools on paired devices.</p>
                  <Show when={current().scope.length > 1}>
                    <div class="mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
                      <For each={current().scope}>
                        {(scope) => (
                          <label class="inline-flex cursor-pointer items-center gap-1.5 font-mono text-meta text-ink-primary">
                            <input
                              type="checkbox"
                              class="h-3.5 w-3.5 shrink-0 cursor-pointer accent-[#c8c5cb]"
                              checked={props.selected.includes(scope)}
                              onChange={() => props.onToggleScope(scope)}
                            />
                            {scope}
                          </label>
                        )}
                      </For>
                    </div>
                  </Show>
                </div>
              </div>
              <div class="flex items-center justify-between gap-3 px-3.5 py-2.5 text-meta">
                <span class="shrink-0 text-ink-secondary">Account</span>
                <Show
                  when={current().user}
                  fallback={
                    <span class="inline-flex min-w-0 items-center gap-1.5 font-mono text-ink-secondary">
                      <span class="h-1.5 w-1.5 shrink-0 rounded-full border border-ink-secondary" aria-hidden="true" />
                      <span class="truncate">Not signed in</span>
                    </span>
                  }
                >
                  {(user) => (
                    <span class="inline-flex min-w-0 items-center gap-1.5 font-mono text-ink-primary">
                      <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-ink-primary" aria-hidden="true" />
                      <span class="truncate">
                        {user().login} · {providerLabel(user().provider)}
                      </span>
                    </span>
                  )}
                </Show>
              </div>
            </div>

            <p class="mt-3 text-meta leading-snug text-ink-secondary">
              <Show when={current().clientDomain} fallback="Unverified client.">
                Published by{" "}
                <span class="text-ink-body">{current().clientDomain}</span>.
              </Show>{" "}
              Access will be sent to{" "}
              <span class="text-ink-body">{current().redirectHost}</span>.
            </p>

            <Show when={current().redirectIsLoopback}>
              <div class="mt-3">
                <StatusBanner tone="warning" title="This sends access to an app on your computer.">
                  Continue only if you just started signing in from it.
                </StatusBanner>
              </div>
            </Show>

            <Show when={props.error}>
              {(message) => (
                <div class="mt-3">
                  <StatusBanner tone="error" title="Authorization failed">
                    {message()}
                  </StatusBanner>
                </div>
              )}
            </Show>

            <Show
              when={current().user}
              fallback={
                <div class="mt-6 flex flex-col gap-3">
                  <p class="text-ui leading-snug text-ink-secondary">
                    Sign in to allow this app to use your shellbri account.
                  </p>
                  <div class="flex flex-col gap-2">
                    <For each={current().providers}>
                      {(provider, index) => (
                        <Button
                          variant={index() === 0 ? "primary" : "secondary"}
                          class="h-10 w-full rounded-[6px] text-ui"
                          disabled={props.busy}
                          onClick={() => props.onDecide(provider)}
                        >
                          <Icon name={provider === "github" ? "github" : "google"} class="h-4 w-4" />
                          Continue with {providerLabel(provider)}
                        </Button>
                      )}
                    </For>
                  </div>
                  <div class="mt-1 flex w-full items-center justify-between text-ui text-ink-secondary">
                    <button
                      type="button"
                      class="transition-colors hover:text-ink-primary disabled:pointer-events-none disabled:opacity-40"
                      disabled={props.busy}
                      onClick={() => props.onDecide("deny")}
                    >
                      Deny
                    </button>
                    <a href="/console" class="transition-colors hover:text-ink-primary">
                      Console
                    </a>
                  </div>
                </div>
              }
            >
              <>
                <Button
                  variant="primary"
                  class="mt-6 h-10 w-full rounded-[6px] text-ui"
                  disabled={props.busy}
                  onClick={() => props.onDecide("approve")}
                >
                  <Icon name="check" class="h-4 w-4" />
                  {props.busy ? "Approving..." : "Approve connection"}
                </Button>
                <div class="mt-4 flex w-full items-center justify-between text-ui text-ink-secondary">
                  <div class="flex items-center gap-2">
                    <button
                      type="button"
                      class="transition-colors hover:text-ink-primary disabled:pointer-events-none disabled:opacity-40"
                      disabled={props.busy}
                      onClick={() => props.onDecide("deny")}
                    >
                      Deny
                    </button>
                    <span class="text-border" aria-hidden="true">
                      ·
                    </span>
                    <button
                      type="button"
                      class="transition-colors hover:text-ink-primary disabled:pointer-events-none disabled:opacity-40"
                      disabled={props.busy}
                      onClick={() => props.onSwitchAccount?.()}
                    >
                      Switch account
                    </button>
                  </div>
                  <a href="/console" class="transition-colors hover:text-ink-primary">
                    Console
                  </a>
                </div>
              </>
            </Show>
          </>
        )}
      </Show>
    </AuthFrame>
  );
}

export default function Consent() {
  const [info, setInfo] = createSignal<ConsentInfo | null>(null);
  const [selected, setSelected] = createSignal<string[]>([]);
  const [error, setError] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);

  createEffect(
    () => undefined,
    () => {
      void (async () => {
        try {
          const data = await api<ConsentInfo & { redirect?: string }>(
            `/api/authorize${window.location.search}`
          );
          if (data.redirect) {
            window.location.replace(data.redirect);
            return;
          }
          setInfo(data);
          setSelected(data.scope);
        } catch (err) {
          setError(err instanceof Error ? err.message : "Authorization failed.");
        }
      })();
    },
  );

  const toggleScope = (scope: string) => {
    setSelected((current) =>
      current.includes(scope) ? current.filter((item) => item !== scope) : [...current, scope]
    );
  };

  const decide = async (decision: string) => {
    const current = info();
    if (!current) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ redirect?: string }>("/api/authorize", {
        method: "POST",
        body: JSON.stringify({ handle: current.handle, decision, scopes: selected() }),
      });
      if (result.redirect) {
        window.location.assign(result.redirect);
      } else {
        setError("The server did not return a redirect.");
        setBusy(false);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authorization failed.");
      setBusy(false);
    }
  };

  const switchAccount = async () => {
    if (busy()) return;
    setBusy(true);
    try {
      await api("/api/logout", { method: "POST" });
      const next = `${window.location.pathname}${window.location.search}`;
      window.location.href = `/login?next=${encodeURIComponent(next)}`;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not switch account.");
      setBusy(false);
    }
  };

  return (
    <ConsentView
      info={info()}
      selected={selected()}
      error={error()}
      busy={busy()}
      onToggleScope={toggleScope}
      onDecide={(decision) => void decide(decision)}
      onSwitchAccount={() => void switchAccount()}
    />
  );
}
