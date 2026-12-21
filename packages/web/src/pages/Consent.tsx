import { createSignal, For, onMount, Show } from "solid-js";
import { api, providerLabel } from "../api";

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
    <div class="mx-auto max-w-lg">
      <Show
        when={info()}
        fallback={
          <div class="card bg-base-100 shadow">
            <div class="card-body">
              <Show
                when={error()}
                fallback={
                  <div class="flex justify-center py-8">
                    <span class="loading loading-spinner loading-lg" />
                  </div>
                }
              >
                <h1 class="card-title text-xl">Authorization error</h1>
                <div class="alert alert-error text-sm">{error()}</div>
                <p class="text-sm text-base-content/70">
                  Close this tab and start again from your app.
                </p>
              </Show>
            </div>
          </div>
        }
      >
        {(current) => (
          <div class="card bg-base-100 shadow">
            <div class="card-body">
              <h1 class="card-title text-xl">Allow {current().clientName} to access shellbri?</h1>
              <p class="text-sm text-base-content/70">
                <Show
                  when={current().clientDomain}
                  fallback="This app registered itself; its name is not verified."
                >
                  Published by <span class="font-medium">{current().clientDomain}</span>.
                </Show>{" "}
                Access will be sent to <span class="font-medium">{current().redirectHost}</span>.
              </p>

              <Show when={current().redirectIsLoopback}>
                <div class="alert alert-warning text-sm">
                  <span>
                    <span class="font-semibold">This sends access to an app on your computer.</span>{" "}
                    Continue only if you just started signing in from it.
                  </span>
                </div>
              </Show>

              <Show when={current().scope.length > 0}>
                <div>
                  <h2 class="mb-2 text-sm font-semibold">Permissions</h2>
                  <div class="flex flex-col gap-1">
                    <For each={current().scope}>
                      {(scope) => (
                        <label class="flex cursor-pointer items-center gap-2 text-sm">
                          <input
                            type="checkbox"
                            class="checkbox checkbox-sm checkbox-primary"
                            checked={selected().includes(scope)}
                            onChange={() => toggleScope(scope)}
                          />
                          <span class="font-mono">{scope}</span>
                        </label>
                      )}
                    </For>
                  </div>
                </div>
              </Show>

              <Show when={error()}>
                <div class="alert alert-error text-sm">{error()}</div>
              </Show>

              <Show
                when={current().user}
                fallback={
                  <>
                    <p class="text-sm text-base-content/70">
                      Sign in to allow this app to use your shellbri account.
                    </p>
                    <div class="flex flex-col gap-2">
                      <For each={current().providers}>
                        {(provider) => (
                          <button
                            class="btn btn-primary"
                            disabled={busy()}
                            onClick={() => void decide(provider)}
                          >
                            Continue with {providerLabel(provider)}
                          </button>
                        )}
                      </For>
                      <button
                        class="btn btn-ghost"
                        disabled={busy()}
                        onClick={() => void decide("deny")}
                      >
                        Deny
                      </button>
                    </div>
                  </>
                }
              >
                {(user) => (
                  <>
                    <p class="text-sm text-base-content/70">
                      Signed in as <span class="font-medium">{user().login}</span> via{" "}
                      {providerLabel(user().provider)}.
                    </p>
                    <div class="flex gap-2">
                      <button
                        class="btn btn-primary flex-1"
                        disabled={busy()}
                        onClick={() => void decide("approve")}
                      >
                        Allow
                      </button>
                      <button
                        class="btn btn-ghost"
                        disabled={busy()}
                        onClick={() => void decide("deny")}
                      >
                        Deny
                      </button>
                    </div>
                  </>
                )}
              </Show>

              <p class="text-xs text-base-content/60">
                You can revoke this app's access later from your shellbri console.
              </p>
            </div>
          </div>
        )}
      </Show>
    </div>
  );
}
