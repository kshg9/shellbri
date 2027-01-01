import { createEffect, For, Show } from "solid-js";
import { providerLabel, type SessionInfo } from "../api";
import AuthFrame from "../components/AuthFrame";
import { ButtonLink } from "../components/Button";
import Icon from "../components/Icon";
import StatusBanner from "../components/StatusBanner";

function safeNextPath(raw: string | null): string {
  if (!raw || raw.length > 2000) return "/console";
  if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return "/console";
  if (/[\u0000-\u001f\u007f]/.test(raw)) return "/console";
  try {
    const parsed = new URL(raw, window.location.origin);
    if (parsed.origin !== window.location.origin || parsed.pathname.startsWith("//")) return "/console";
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/console";
  }
}

export default function Login(props: { session: SessionInfo | null }) {
  const params = new URLSearchParams(window.location.search);
  const next = safeNextPath(params.get("next"));
  const invite = params.get("invite")?.trim() || null;
  const error = params.get("error");
  const providers = () => props.session?.providers ?? [];

  const loginHref = (provider: string) => {
    const q = new URLSearchParams({ next });
    if (invite) q.set("invite", invite);
    return `/login/${provider}?${q.toString()}`;
  };

  const meta = () => {
    if (props.session?.user) {
      return `${props.session.user.login} · ${providerLabel(props.session.user.provider)}`;
    }
    return `${providers().length > 0 ? providers().map(providerLabel).join(" · ") : "OAuth 2.1"} · console session`;
  };

  createEffect(
    () => props.session?.user,
    (user) => {
      if (user) window.location.replace(next);
    },
  );

  return (
    <AuthFrame title="Sign in to shellbri" meta={meta()}>
      <Show when={invite && !error}>
        <div class="mb-4">
          <StatusBanner tone="info" title="Invite link detected">
            Sign in below to activate your account. Invite access is applied when you sign in.
          </StatusBanner>
        </div>
      </Show>

      <Show when={error}>
        <div class="mb-4">
          <StatusBanner tone="error" title="Sign-in failed">
            {error === "access_denied"
              ? "Sign-in was cancelled. Try again when you are ready."
              : "Sign-in failed. Try again."}
          </StatusBanner>
        </div>
      </Show>

      <Show
        when={providers().length > 0}
        fallback={
          <StatusBanner tone="warning" title="No sign-in provider configured">
            Add GitHub or Google OAuth credentials to{" "}
            <code class="font-mono">.dev.vars</code>.
          </StatusBanner>
        }
      >
        <div class="flex flex-col gap-2">
          <For each={providers()}>
            {(provider, index) => (
              <ButtonLink
                href={loginHref(provider)}
                variant={index() === 0 ? "primary" : "secondary"}
                class="h-10 w-full rounded-[6px] text-ui"
              >
                <Icon name={provider === "github" ? "github" : "google"} class="h-4 w-4" />
                Sign in with {providerLabel(provider)}
              </ButtonLink>
            )}
          </For>
        </div>
      </Show>

      <div class="mt-4 flex w-full items-center justify-between text-ui text-ink-secondary">
        <a href="/" class="transition-colors hover:text-ink-primary">
          Back to overview
        </a>
        <a href="/console" class="transition-colors hover:text-ink-primary">
          Console
        </a>
      </div>
    </AuthFrame>
  );
}
