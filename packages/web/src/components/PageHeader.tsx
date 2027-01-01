import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";

export default function PageHeader(props: {
  eyebrow?: JSX.Element | string | undefined;
  title: string;
  description?: JSX.Element | string | undefined;
  actions?: JSX.Element | undefined;
}) {
  return (
    <section class="flex flex-col gap-2">
      <Show when={props.eyebrow}>
        <p class="font-mono text-mono-sm text-ink-secondary tabular-nums">{props.eyebrow}</p>
      </Show>
      <div class="flex flex-col justify-between gap-4 sm:flex-row sm:items-end">
        <div class="flex min-w-0 flex-col gap-1">
          <h1 class="font-headline text-page-title text-ink-primary">{props.title}</h1>
          <Show when={props.description}>
            <p class="max-w-prose text-pretty font-body text-body-md text-ink-secondary">
              {props.description}
            </p>
          </Show>
        </div>
        <Show when={props.actions}>
          <div class="flex shrink-0 items-center gap-4">{props.actions}</div>
        </Show>
      </div>
    </section>
  );
}
