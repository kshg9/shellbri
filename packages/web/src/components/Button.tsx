import { splitProps, type JSX } from "solid-js";

type ButtonVariant = "primary" | "secondary" | "destructive";
type ButtonSize = "sm" | "md";

const BASE =
  "inline-flex select-none whitespace-nowrap items-center justify-center gap-2 rounded-[6px] font-label transition-[color,background-color,border-color,opacity,transform] duration-[120ms] ease-out active:scale-[0.98] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent disabled:pointer-events-none disabled:opacity-50 disabled:active:scale-100";

const VARIANTS: Record<ButtonVariant, string> = {
  primary: "btn-graphite text-ink-primary",
  secondary:
    "border border-border bg-surface-elevated text-ink-body hover:border-ink-dim hover:bg-surface-card hover:text-ink-primary",
  destructive:
    "border border-border bg-surface-elevated text-ink-body hover:border-ink-dim hover:bg-surface-card hover:text-ink-primary",
};

const SIZES: Record<ButtonSize, string> = {
  sm: "h-7 px-2.5 text-label-sm",
  md: "h-10 px-4 text-label-md",
};

function buttonClass(
  variant: ButtonVariant = "secondary",
  size: ButtonSize = "md",
  extra?: string
): string {
  return [BASE, VARIANTS[variant], SIZES[size], extra].filter(Boolean).join(" ");
}

type ButtonProps = JSX.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
};

export function Button(props: ButtonProps) {
  const [local, rest] = splitProps(props, ["variant", "size", "class", "children", "type"]);
  return (
    <button
      {...rest}
      type={local.type ?? "button"}
      class={buttonClass(local.variant, local.size, local.class)}
    >
      {local.children}
    </button>
  );
}

type ButtonLinkProps = JSX.AnchorHTMLAttributes<HTMLAnchorElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
};

export function ButtonLink(props: ButtonLinkProps) {
  const [local, rest] = splitProps(props, ["variant", "size", "class", "children"]);
  return (
    <a {...rest} class={buttonClass(local.variant, local.size, local.class)}>
      {local.children}
    </a>
  );
}
