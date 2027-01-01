import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { STATUS_TONE_CLASSES, type StatusTone } from "../lib/status";

export default function StatusBanner(props: {
  tone?: StatusTone;
  title?: string;
  class?: string;
  children?: JSX.Element;
}) {
  const tone = () => props.tone ?? "info";
  return (
    <div
      role="alert"
      class={`rounded-[6px] border px-3 py-2 text-ui ${STATUS_TONE_CLASSES[tone()]} ${props.class ?? ""}`}
    >
      <Show when={props.title}>
        {(title) => <p class="font-body text-ui font-medium">{title()}</p>}
      </Show>
      <Show when={props.children}>
        <div class={`text-pretty text-ui ${props.title ? "mt-0.5 opacity-80" : ""}`}>
          {props.children}
        </div>
      </Show>
    </div>
  );
}
