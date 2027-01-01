import { Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { STATUS_TONE_CLASSES, type StatusTone } from "../lib/status";
import Icon, { type IconName } from "./Icon";

const ICONS: Record<StatusTone, IconName> = {
  info: "info",
  warning: "alert",
  error: "alert",
  success: "check",
};

export default function Alert(props: {
  tone?: StatusTone;
  icon?: IconName;
  class?: string;
  children: JSX.Element;
}) {
  const tone = () => props.tone ?? "info";
  return (
    <div
      role="alert"
      class={`flex items-start gap-2.5 rounded-md border px-4 py-3 font-body text-body-sm ${STATUS_TONE_CLASSES[tone()]} ${props.class ?? ""}`}
    >
      <Show when={props.icon ?? ICONS[tone()]}>
        {(name) => <Icon name={name()} class="mt-0.5 h-4 w-4 shrink-0 text-ink-secondary" />}
      </Show>
      <div class="min-w-0">{props.children}</div>
    </div>
  );
}
