import { createEffect, For, Show } from "solid-js";
import { providerLabel, type SessionInfo } from "../api";
import Alert from "../components/Alert";
import { ButtonLink } from "../components/Button";
import { Card } from "../components/Card";
import Icon from "../components/Icon";
import Logo from "../components/Logo";

export default function Login(props: { session: SessionInfo | null }) {
  const params = new URLSearchParams(window.location.search);
  const next = params.get("next") ?? "/console";
  const invite = params.get("invite")?.trim() || null;
  const error = params.get("error");
  const providers = () => props.session?.providers ?? [];

  const loginHref = (provider: string) => {
    const q = new URLSearchParams({ next });
    if (invite) q.set("invite", invite);
    return `/login/${provider}?${q.toString()}`;
  };

  createEffect(() => {
    if (props.session?.user) window.location.replace(next);
  });

  return (
    <div class="mx-auto flex w-full max-w-md flex-1 flex-col justify-center">
      <Card class="gap-6 p-8">
        <header class="flex flex-col gap-4">
          <Logo class="h-10 w-10 rounded-[6px]" />
          <div class="flex flex-col gap-1">
            <h1 class="font-display text-[32px] font-medium leading-10 tracking-[-0.4px] text-on-surface">
              Sign in to shellbri
            </h1>
            <p class="text-pretty text-[15px] leading-6 text-on-surface-variant">
              Use your account to manage paired devices and connect MCP clients.
            </p>
          </div>
        </header>

        <Show when={invite && !error}>
          <Alert tone="info">
            Invite link detected. Sign in below to activate your account (invite access will be applied when you sign in).
          </Alert>
        </Show>

        <Show when={error}>
          <Alert tone="error">
            {error === "access_denied" ? "Sign-in was cancelled." : "Sign-in failed. Try again."}
          </Alert>
        </Show>

        <Show
          when={providers().length > 0}
          fallback={
            <Alert tone="warning">
              No sign-in provider is configured yet. Add GitHub or Google OAuth credentials to{" "}
              <code class="font-mono">.dev.vars</code>.
            </Alert>
          }
        >
          <div class="flex flex-col gap-2">
            <For each={providers()}>
              {(provider) => (
                <ButtonLink
                  href={loginHref(provider)}
                  variant="primary"
                  class="w-full"
                >
                  <Icon name={provider === "github" ? "github" : "google"} class="h-4 w-4" />
                  Sign in with {providerLabel(provider)}
                </ButtonLink>
              )}
            </For>
          </div>
        </Show>
      </Card>
    </div>
  );
}
