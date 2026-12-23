import { Show, type JSX } from "solid-js";
import { api, providerLabel, type SessionInfo } from "../api";
import Icon from "./Icon";
import Logo from "./Logo";

export type Page = "overview" | "console" | "admin" | "login" | "device" | "authorize";

function NavLink(props: { href: string; label: string; active: boolean }) {
  return (
    <a
      href={props.href}
      aria-current={props.active ? "page" : undefined}
      class={`font-body text-sm font-medium leading-5 tracking-[0.1px] transition-colors duration-150 ${
        props.active ? "text-on-surface" : "text-outline hover:text-on-surface"
      }`}
    >
      {props.label}
    </a>
  );
}

export default function AppShell(props: {
  session: SessionInfo | null;
  page: Page;
  minimal?: boolean;
  children: JSX.Element;
}) {
  const signOut = async () => {
    try {
      await api("/api/logout", { method: "POST" });
    } finally {
      window.location.href = "/";
    }
  };

  return (
    <div class="flex min-h-screen flex-col bg-surface text-on-surface">
      <header class="border-b border-outline-variant bg-surface">
        <div class="mx-auto flex w-full max-w-4xl items-center justify-between gap-4 px-4 py-4 md:px-6">
          <a
            href="/"
            class="inline-flex items-center gap-2 text-on-surface focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-outline"
          >
            <Logo class="h-6 w-6 shrink-0 rounded-[4px]" />
            <span class="font-body text-[17px] font-medium leading-6">shellbri</span>
            <span class="hidden font-mono text-[13px] leading-5 font-medium tracking-[0.4px] text-outline sm:inline">
              / control plane
            </span>
          </a>

          <Show when={!props.minimal}>
            <nav aria-label="Primary navigation" class="flex items-center gap-4">
              <Show when={props.session?.user}>
                {(user) => (
                  <>
                    <span class="hidden font-mono text-[13px] leading-5 font-medium tracking-[0.4px] text-outline sm:inline">
                      {user().login} · {providerLabel(user().provider)}
                    </span>
                    <span
                      class="hidden h-4 w-px bg-outline-variant sm:inline-block"
                      aria-hidden="true"
                    />
                  </>
                )}
              </Show>
              <NavLink href="/" label="Overview" active={props.page === "overview"} />
              <NavLink href="/console" label="Console" active={props.page === "console"} />
              <Show when={props.session?.user?.isAdmin}>
                <NavLink href="/admin/invites" label="Invites" active={props.page === "admin"} />
              </Show>
              <Show
                when={props.session?.user}
                fallback={
                  <NavLink href="/login" label="Sign in" active={props.page === "login"} />
                }
              >
                <button
                  type="button"
                  class="font-body text-sm font-medium leading-5 tracking-[0.1px] text-outline transition-colors duration-150 hover:text-on-surface"
                  onClick={() => void signOut()}
                >
                  Sign out
                </button>
              </Show>
            </nav>
          </Show>
        </div>
      </header>

      <main class="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-8 px-4 py-8 md:px-6 md:py-12">
        {props.children}
      </main>

      <Show when={!props.minimal}>
        <footer class="border-t border-outline-variant bg-surface">
          <div class="mx-auto flex w-full max-w-4xl flex-col items-start justify-between gap-2 px-4 py-6 sm:flex-row sm:items-center md:px-6">
            <p class="text-sm leading-6 text-outline">
              shellbri · Remote MCP control plane deployed on Cloudflare Workers.
            </p>
            <a
              href="https://github.com/kshg9/shellbri"
              target="_blank"
              rel="noreferrer"
              class="inline-flex shrink-0 items-center gap-1.5 font-mono text-[13px] leading-5 font-medium tracking-[0.4px] text-on-surface-variant transition-colors hover:text-on-surface"
            >
              Documentation · Self-hosted
              <Icon name="external" class="h-3.5 w-3.5" />
            </a>
          </div>
        </footer>
      </Show>
    </div>
  );
}
