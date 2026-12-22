import { Show, type JSX } from "solid-js";
import Icon, { type IconName } from "./Icon";

export type AlertTone = "info" | "warning" | "error" | "success";

const TONES: Record<AlertTone, string> = {
  info: "border-outline-variant bg-surface-low text-on-surface-variant",
  warning: "border-warning/30 bg-warning-container text-on-warning-container",
  error: "border-error/30 bg-error-container text-on-error-container",
  success: "border-success/30 bg-success-container text-on-success-container",
};

const ICONS: Record<AlertTone, IconName> = {
  info: "info",
  warning: "alert",
  error: "alert",
  success: "check",
};

export default function Alert(props: {
  tone?: AlertTone;
  icon?: IconName;
  class?: string;
  children: JSX.Element;
}) {
  const tone = () => props.tone ?? "info";
  return (
    <div
      role="alert"
      class={`flex items-start gap-3 rounded-md border px-4 py-3 text-[15px] leading-6 ${TONES[tone()]} ${props.class ?? ""}`}
    >
      <Show when={props.icon ?? ICONS[tone()]}>
        {(name) => <Icon name={name()} class="mt-0.5 h-4 w-4 shrink-0" />}
      </Show>
      <div class="min-w-0">{props.children}</div>
    </div>
  );
}
