import { splitProps, type JSX } from "solid-js";

export function Card(props: JSX.HTMLAttributes<HTMLElement>) {
  const [local, rest] = splitProps(props, ["class", "children"]);
  return (
    <article
      {...rest}
      class={`flex flex-col gap-4 rounded-md border border-outline-variant bg-surface-low p-6 ${local.class ?? ""}`}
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
    <h2
      {...rest}
      class={`font-display text-[22px] font-medium leading-7 tracking-[-0.2px] text-on-surface ${local.class ?? ""}`}
    >
      {local.children}
    </h2>
  );
}

export function CardDescription(props: JSX.HTMLAttributes<HTMLParagraphElement>) {
  const [local, rest] = splitProps(props, ["class", "children"]);
  return (
    <p
      {...rest}
      class={`text-pretty text-[15px] leading-6 text-on-surface-variant ${local.class ?? ""}`}
    >
      {local.children}
    </p>
  );
}
