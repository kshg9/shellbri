import { omit } from "solid-js";
import type { JSX } from "@solidjs/web";

export function Card(props: JSX.HTMLAttributes<HTMLElement>) {
  const rest = omit(props, "class", "children");
  return (
    <article
      {...rest}
      class={["flex flex-col gap-4 rounded-md border border-border bg-surface-elevated p-6", props.class]}
    >
      {props.children}
    </article>
  );
}

export function CardHeader(props: JSX.HTMLAttributes<HTMLElement>) {
  const rest = omit(props, "class", "children");
  return (
    <header {...rest} class={["flex flex-col gap-1", props.class]}>
      {props.children}
    </header>
  );
}

export function CardTitle(props: JSX.HTMLAttributes<HTMLHeadingElement>) {
  const rest = omit(props, "class", "children");
  return (
    <h2 {...rest} class={["font-title text-title-md text-ink-primary", props.class]}>
      {props.children}
    </h2>
  );
}

export function CardDescription(props: JSX.HTMLAttributes<HTMLParagraphElement>) {
  const rest = omit(props, "class", "children");
  return (
    <p
      {...rest}
      class={["font-body text-body-sm text-ink-secondary", props.class]}
    >
      {props.children}
    </p>
  );
}
