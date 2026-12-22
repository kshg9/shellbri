import { splitProps, type JSX } from "solid-js";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "destructive";
export type ButtonSize = "sm" | "md";

const BASE =
  "inline-flex items-center justify-center gap-2 rounded font-body font-medium tracking-[0.1px] transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-outline disabled:pointer-events-none disabled:opacity-50";

const VARIANTS: Record<ButtonVariant, string> = {
  primary: "bg-primary text-on-primary hover:bg-white",
  secondary:
    "border border-outline-variant bg-surface-low text-on-surface hover:bg-surface-high",
  ghost: "text-on-surface-variant hover:bg-surface-container hover:text-on-surface",
  destructive:
    "border border-error-container bg-error-container text-on-error-container hover:bg-surface-high",
};

const SIZES: Record<ButtonSize, string> = {
  sm: "px-3 py-1.5 text-[13px] leading-5",
  md: "px-4 py-2 text-sm leading-5",
};

export function buttonClass(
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
