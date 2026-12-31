export type StatusTone = "info" | "warning" | "error" | "success";

export const STATUS_TONE_CLASSES: Record<StatusTone, string> = {
  info: "border-border bg-surface-elevated text-ink-body",
  warning: "border-border bg-surface-elevated text-ink-body",
  error: "border-ink-dim bg-surface-elevated text-ink-primary",
  success: "border-border bg-surface-elevated text-ink-body",
};
