import { splitProps, type JSX } from "solid-js";

export function Card(props: JSX.HTMLAttributes<HTMLElement>) {
  const [local, rest] = splitProps(props, ["class", "children"]);
  return (
    <article
      {...rest}
      class={`flex flex-col gap-4 rounded-md border border-border bg-surface-elevated p-6 ${local.class ?? ""}`}
    >
      {local.children}
    </article>
  );
}

export function CardHeader(props: JSX.HTMLAttributes<HTMLElement>) {
  const [local, rest] = splitProps(props, ["class", "children"]);
  return (
    <header {...rest} class={`flex flex-col gap-1 ${local.class ?? ""}`}>
      {local.children}
    </header>
  );
}

export function CardTitle(props: JSX.HTMLAttributes<HTMLHeadingElement>) {
  const [local, rest] = splitProps(props, ["class", "children"]);
  return (
    <h2 {...rest} class={`font-title text-title-md text-ink-primary ${local.class ?? ""}`}>
      {local.children}
    </h2>
  );
}

export function CardDescription(props: JSX.HTMLAttributes<HTMLParagraphElement>) {
  const [local, rest] = splitProps(props, ["class", "children"]);
  return (
    <p
      {...rest}
      class={`font-body text-body-sm text-ink-secondary ${local.class ?? ""}`}
    >
      {local.children}
    </p>
  );
}
