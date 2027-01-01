import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";

function LockIcon() {
  return (
    <svg viewBox="0 0 24 24" class="h-5 w-5" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11V7a4 4 0 0 1 8 0v4" />
    </svg>
  );
}

function LinkIcon() {
  return (
    <svg viewBox="0 0 24 24" class="h-[18px] w-[18px]" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
      <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
    </svg>
  );
}

function ArrowLeftIcon() {
  return (
    <svg viewBox="0 0 24 24" class="h-[18px] w-[18px]" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M19 12H5" />
      <path d="m12 19-7-7 7-7" />
    </svg>
  );
}

export function InviteGate(props: {
  eyebrow: string;
  icon?: JSX.Element;
  children: JSX.Element;
  footer?: JSX.Element;
}) {
  return (
    <div class="flex min-h-dvh flex-col items-center justify-center bg-surface px-6 py-8 text-ink-body">
      <main class="flex w-full max-w-[440px] flex-col gap-6">
        <div class="flex flex-col items-center gap-2 text-center">
          <div class="flex h-10 w-10 items-center justify-center rounded-sm border border-border bg-surface-card text-ink-primary">
            {props.icon ?? <LockIcon />}
          </div>
          <p class="font-mono text-mono-xs uppercase text-ink-secondary">{props.eyebrow}</p>
        </div>
        {props.children}
        <Show when={props.footer}>{props.footer}</Show>
      </main>
    </div>
  );
}

export default function InviteRequired(props: {
  title?: string | undefined;
  description?: string | undefined;
  message?: string | undefined;
  homeHref?: string | undefined;
  actionLabel?: string | undefined;
  footnote?: string | undefined;
  children?: JSX.Element | undefined;
}) {
  return (
    <InviteGate
      eyebrow="Invite-only service"
      footer={
        <p class="text-center text-body-sm text-ink-secondary">
          {props.footnote ??
            "Have an invite link? Open it directly in your browser to activate your account."}
        </p>
      }
    >
      <section
        aria-labelledby="invite-required-heading"
        class="flex flex-col gap-6 rounded-md border border-border bg-surface-elevated p-8"
      >
        <div class="flex flex-col gap-1">
          <h1
            id="invite-required-heading"
            class="font-display text-headline-md text-ink-primary"
          >
            {props.title ?? "Invite required"}
          </h1>
          <p class="text-body-md text-ink-secondary">
            {props.description ?? "Access to this workspace is restricted to invited accounts."}
          </p>
        </div>
        <div class="flex items-start gap-2 rounded-sm border border-border bg-surface-recessed p-4">
          <span class="shrink-0 text-ink-secondary">
            <LinkIcon />
          </span>
          <p class="text-body-sm text-ink-body">
            {props.message ??
              "This service is invite-only. Open your invite link to create an account."}
          </p>
        </div>
        {props.children}
        <a
          href={props.homeHref ?? "/"}
          class="inline-flex h-10 w-full items-center justify-center gap-2 rounded-sm border border-border bg-gradient-to-b from-nav-hover to-surface px-4 text-label-md text-ink-primary shadow-[inset_0_1px_0_rgba(255,255,255,0.16),0_1px_2px_rgba(0,0,0,0.45)] transition-colors duration-[120ms] ease-out hover:border-ink-dim active:scale-[0.98] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
        >
          <ArrowLeftIcon />
          <span>{props.actionLabel ?? "Return home"}</span>
        </a>
      </section>
    </InviteGate>
  );
}
