import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { api, type SessionInfo } from "../api";
import Icon from "./Icon";
import Logo from "./Logo";

export type Page = "overview" | "console" | "admin";

const NAV_BUTTON_CLASS =
  "btn-graphite inline-flex h-7 items-center rounded-sm px-2 font-nav text-nav-link uppercase whitespace-nowrap transition-colors duration-[120ms] ease-out focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent active:scale-[0.98]";

function NavLink(props: { href: string; label: string; active: boolean }) {
  return (
    <a
      href={props.href}
      aria-current={props.active ? "page" : undefined}
      class={`inline-flex h-7 shrink-0 items-center rounded-sm px-2 font-nav text-nav-link uppercase whitespace-nowrap transition-colors duration-[120ms] ease-out focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent ${
        props.active
          ? "bg-white/[0.08] text-ink-body"
          : "text-ink-secondary hover:bg-nav-hover hover:text-ink-body"
      }`}
    >
      {props.label}
    </a>
  );
}

export default function AppShell(props: {
  session: SessionInfo | null;
  page: Page;
  children: JSX.Element;
}) {
  const signOut = async () => {
    try {
      await api("/api/logout", { method: "POST" });
    } finally {
      window.location.href = "/";
    }
  };

  const links = () => (
    <>
      <NavLink href="/" label="Overview" active={props.page === "overview"} />
      <NavLink href="/console" label="Console" active={props.page === "console"} />
      <Show when={props.session?.user?.isAdmin}>
        <NavLink href="/admin/invites" label="Invites" active={props.page === "admin"} />
      </Show>
    </>
  );

  return (
    <div class="flex min-h-dvh flex-col bg-surface text-ink-body">
      <header class="sticky top-0 z-30 shrink-0 border-b border-border bg-nav-bg">
        <div class="grid h-14 grid-cols-[1fr_auto_1fr] items-center px-6 md:h-[76px]">
          <a
            href="/"
            class="justify-self-start inline-flex items-center gap-2 rounded-sm px-2 py-1 transition-colors duration-[120ms] ease-out hover:bg-nav-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
          >
            <Logo class="h-6 w-6 shrink-0 rounded-sm" />
            <span class="font-nav text-nav-brand text-ink-body whitespace-nowrap">ShellBri</span>
          </a>

          <nav aria-label="Primary navigation" class="justify-self-center hidden items-center gap-1.5 md:flex">
            {links()}
          </nav>

          <div class="justify-self-end flex items-center gap-2">
            <Show when={props.session?.user}>
              <button
                type="button"
                class={NAV_BUTTON_CLASS}
                onClick={() => void signOut()}
              >
                Sign out
              </button>
            </Show>
            <Show when={!props.session?.user}>
              <a href="/login" class={NAV_BUTTON_CLASS}>
                Sign in
              </a>
            </Show>
            <a
              href="https://github.com/kshg9/shellbri"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="GitHub repository"
              class="inline-flex h-7 w-7 items-center justify-center rounded-sm text-ink-secondary transition-colors duration-[120ms] ease-out hover:bg-nav-hover hover:text-ink-body focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
            >
              <Icon name="github" class="h-5 w-5" />
            </a>
          </div>
        </div>

        <nav
          aria-label="Primary navigation mobile"
          class="flex items-center gap-1 overflow-x-auto border-t border-border px-4 py-1.5 md:hidden"
        >
          {links()}
        </nav>
      </header>

      <main class="mx-auto flex w-full max-w-[960px] flex-1 flex-col gap-6 px-6 py-8">
        {props.children}
      </main>
    </div>
  );
}
