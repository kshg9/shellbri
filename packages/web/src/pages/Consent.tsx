import { createSignal, For, onMount, Show } from "solid-js";
import { api, providerLabel } from "../api";
import Alert from "../components/Alert";
import { Button } from "../components/Button";
import { Card } from "../components/Card";
import Icon from "../components/Icon";
import Spinner from "../components/Spinner";

interface ConsentInfo {
  handle: string;
  clientName: string;
  clientDomain: string | null;
  redirectHost: string;
  redirectIsLoopback: boolean;
  scope: string[];
  user: { login: string; provider: string } | null;
  providers: string[];
}

export default function Consent() {
  const [info, setInfo] = createSignal<ConsentInfo | null>(null);
  const [selected, setSelected] = createSignal<string[]>([]);
  const [error, setError] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);

  onMount(async () => {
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
  });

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

  return (
    <div class="mx-auto flex w-full max-w-lg flex-col">
      <Show
        when={info()}
        fallback={
          <Card class="gap-4 p-8">
            <Show
              when={error()}
              fallback={
                <div class="flex justify-center py-8">
                  <Spinner class="h-8 w-8" />
                </div>
              }
            >
              <header class="flex flex-col gap-1">
                <span class="font-mono text-[13px] leading-5 font-medium uppercase tracking-[0.4px] text-outline">
                  Authorization request
                </span>
                <h1 class="font-display text-[32px] font-medium leading-10 tracking-[-0.4px] text-on-surface">
                  Authorization error
                </h1>
              </header>
              <Alert tone="error">{error()}</Alert>
              <p class="text-[15px] leading-6 text-on-surface-variant">
                Close this tab and start again from your app.
              </p>
            </Show>
          </Card>
        }
      >
        {(current) => (
          <Card class="gap-6 p-8">
            <header class="flex flex-col gap-1">
              <span class="font-mono text-[13px] leading-5 font-medium uppercase tracking-[0.4px] text-outline">
                Authorization request
              </span>
              <h1 class="font-display text-[32px] font-medium leading-10 tracking-[-0.4px] text-on-surface">
                Allow {current().clientName} to access shellbri?
              </h1>
              <p class="text-pretty text-[15px] leading-6 text-on-surface-variant">
                <Show
                  when={current().clientDomain}
                  fallback="This app registered itself; its name is not verified."
                >
                  Published by{" "}
                  <span class="font-medium text-on-surface">{current().clientDomain}</span>.
                </Show>{" "}
                Access will be sent to{" "}
                <span class="font-medium text-on-surface">{current().redirectHost}</span>.
              </p>
            </header>

            <Show when={current().redirectIsLoopback}>
              <Alert tone="warning">
                <span class="font-medium">This sends access to an app on your computer.</span>{" "}
                Continue only if you just started signing in from it.
              </Alert>
            </Show>

            <Show when={current().scope.length > 0}>
              <div class="flex flex-col gap-2">
                <h2 class="font-mono text-[13px] leading-5 font-medium uppercase tracking-[0.4px] text-outline">
                  Permissions
                </h2>
                <div class="flex flex-col gap-1.5">
                  <For each={current().scope}>
                    {(scope) => (
                      <label class="flex cursor-pointer items-center gap-2 text-[15px] leading-6 text-on-surface">
                        <input
                          type="checkbox"
                          class="h-4 w-4 accent-[#f5a524]"
                          checked={selected().includes(scope)}
                          onChange={() => toggleScope(scope)}
                        />
                        <span class="font-mono text-sm">{scope}</span>
                      </label>
                    )}
                  </For>
                </div>
              </div>
            </Show>

            <Show when={error()}>
              <Alert tone="error">{error()}</Alert>
            </Show>

            <Show
              when={current().user}
              fallback={
                <>
                  <p class="text-[15px] leading-6 text-on-surface-variant">
                    Sign in to allow this app to use your shellbri account.
                  </p>
                  <div class="flex flex-col gap-2">
                    <For each={current().providers}>
                      {(provider) => (
                        <Button
                          variant="primary"
                          class="w-full"
                          disabled={busy()}
                          onClick={() => void decide(provider)}
                        >
                          <Icon name={provider === "github" ? "github" : "google"} />
                          Continue with {providerLabel(provider)}
                        </Button>
                      )}
                    </For>
                    <Button variant="ghost" disabled={busy()} onClick={() => void decide("deny")}>
                      Deny
                    </Button>
                  </div>
                </>
              }
            >
              {(user) => (
                <>
                  <p class="text-[15px] leading-6 text-on-surface-variant">
                    Signed in as{" "}
                    <span class="font-medium text-on-surface">{user().login}</span> via{" "}
                    {providerLabel(user().provider)}.
                  </p>
                  <div class="flex gap-2">
                    <Button
                      variant="primary"
                      class="flex-1"
                      disabled={busy()}
                      onClick={() => void decide("approve")}
                    >
                      Allow
                    </Button>
                    <Button variant="ghost" disabled={busy()} onClick={() => void decide("deny")}>
                      Deny
                    </Button>
                  </div>
                </>
              )}
            </Show>

            <p class="text-[13px] leading-5 text-outline">
              You can revoke this app's access later from your shellbri console.
            </p>
          </Card>
        )}
      </Show>
    </div>
  );
}
