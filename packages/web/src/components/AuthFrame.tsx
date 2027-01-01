import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import Icon from "./Icon";
import Logo from "./Logo";

export default function AuthFrame(props: {
  title: string;
  meta?: JSX.Element | string;
  children: JSX.Element;
  note?: JSX.Element | string;
}) {
  return (
    <div class="grid min-h-dvh place-items-center bg-canvas px-6 py-12 text-ink-primary">
      <main class="flex w-full max-w-[380px] flex-col items-start">
        <div class="mb-5 flex items-center gap-2.5">
          <Logo class="h-8 w-8 shrink-0 rounded-[6px]" />
          <span class="font-mono text-meta text-ink-secondary">shellbri</span>
        </div>
        <h1 class="text-headline-md text-ink-primary">{props.title}</h1>
        <Show when={props.meta}>
          <p class="mt-1 flex max-w-full flex-wrap items-center text-ui text-ink-secondary">{props.meta}</p>
        </Show>
        <div class="mt-6 w-full">{props.children}</div>
        <p class="mt-7 flex items-start gap-2 text-meta text-ink-secondary">
          <Icon name="shield" class="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{props.note ?? "Scoped OAuth 2.1 token on Cloudflare Workers. Revoke anytime."}</span>
        </p>
      </main>
    </div>
  );
}
