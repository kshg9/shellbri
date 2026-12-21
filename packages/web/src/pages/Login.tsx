import { createEffect, For, Show } from "solid-js";
import { providerLabel, type SessionInfo } from "../api";

export default function Login(props: { session: SessionInfo | null }) {
  const params = new URLSearchParams(window.location.search);
  const next = params.get("next") ?? "/console";
  const error = params.get("error");
  const providers = () => props.session?.providers ?? [];

  createEffect(() => {
    if (props.session?.user) window.location.replace(next);
  });

  return (
    <div class="mx-auto max-w-md">
      <div class="card bg-base-100 shadow">
        <div class="card-body">
          <h1 class="card-title text-2xl">Sign in to shellbri</h1>
          <p class="text-sm text-base-content/70">
            Use your account to manage paired devices and connect MCP clients.
          </p>

          <Show when={error}>
            <div class="alert alert-error text-sm">
              {error === "access_denied" ? "Sign-in was cancelled." : "Sign-in failed. Try again."}
            </div>
          </Show>

          <Show
            when={providers().length > 0}
            fallback={
              <div class="alert alert-warning text-sm">
                No sign-in provider is configured yet. Add GitHub or Google OAuth credentials to
                <code class="mx-1">.dev.vars</code>.
              </div>
            }
          >
            <div class="flex flex-col gap-2 pt-2">
              <For each={providers()}>
                {(provider) => (
                  <a
                    class="btn btn-primary"
                    href={`/login/${provider}?next=${encodeURIComponent(next)}`}
                  >
                    Sign in with {providerLabel(provider)}
                  </a>
                )}
              </For>
            </div>
          </Show>
        </div>
      </div>
    </div>
  );
}
