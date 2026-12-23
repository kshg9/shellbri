import { Show, type JSX } from "solid-js";

export default function PageHeader(props: {
  eyebrow?: string | undefined;
  title: string;
  description?: string | undefined;
  actions?: JSX.Element | undefined;
}) {
  return (
    <section class="flex flex-wrap items-end justify-between gap-4 border-b border-outline-variant pb-6">
      <div class="flex flex-col gap-1">
        <Show when={props.eyebrow}>
          <span class="font-mono text-[13px] leading-5 font-medium uppercase tracking-[0.4px] text-outline">
            {props.eyebrow}
          </span>
        </Show>
        <h1 class="font-display text-[32px] font-medium leading-10 tracking-[-0.5px] text-on-surface md:text-[44px] md:leading-[50px] md:tracking-[-0.8px]">
          {props.title}
        </h1>
        <Show when={props.description}>
          <p class="mt-1 max-w-prose text-pretty text-sm leading-6 text-on-surface-variant">
            {props.description}
          </p>
        </Show>
      </div>
      <Show when={props.actions}>{props.actions}</Show>
    </section>
  );
}
