import { For, Show, type JSX } from "solid-js";
import type { SessionInfo } from "../api";
import Alert from "../components/Alert";
import { ButtonLink } from "../components/Button";
import { Card } from "../components/Card";

interface Feature {
  number: string;
  title: string;
  body: JSX.Element;
}

const FEATURES: Feature[] = [
  {
    number: "01 /",
    title: "One MCP URL",
    body: (
      <>
        Add a single endpoint to your AI client. OAuth discovery, sign-in, and consent happen in
        the browser.
      </>
    ),
  },
  {
    number: "02 /",
    title: "Pair your machines",
    body: (
      <>
        Run <code class="font-mono text-on-surface">shellbri connect</code> on a laptop or server,
        confirm an 8-character code, and it stays connected over an outbound WebSocket.
      </>
    ),
  },
  {
    number: "03 /",
    title: "Tools run locally",
    body: (
      <>
        Read and edit files, search with <code class="font-mono text-on-surface">fd</code> and{" "}
        <code class="font-mono text-on-surface">ripgrep</code>, and run commands or long-lived
        processes on your own hardware.
      </>
    ),
  },
];

export default function Landing(props: { session: SessionInfo | null }) {
  return (
    <div class="flex flex-col gap-8">
      <section class="flex flex-col gap-6 border-b border-outline-variant pb-8">
        <div class="flex flex-col gap-2">
          <span class="font-mono text-[13px] leading-5 font-medium uppercase tracking-[0.4px] text-outline">
            Remote MCP Control Plane
          </span>
          <h1 class="max-w-2xl text-balance font-display text-[32px] font-medium leading-10 tracking-[-0.5px] text-on-surface md:text-[44px] md:leading-[50px] md:tracking-[-0.8px]">
            shellbri
          </h1>
          <p class="max-w-prose text-pretty text-base leading-7 text-on-surface-variant">
            Give your AI client a single MCP endpoint and let it work on the machines you pair. The
            cloud only carries messages; commands and file access stay on your computer.
          </p>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <Show
            when={props.session?.user}
            fallback={
              <ButtonLink href="/login" variant="primary">
                Sign in
              </ButtonLink>
            }
          >
            <ButtonLink href="/console" variant="primary">
              Open console
            </ButtonLink>
          </Show>
          <ButtonLink
            href="https://github.com/kshg9/shellbri"
            target="_blank"
            rel="noreferrer"
            variant="secondary"
          >
            Self-hosted
          </ButtonLink>
        </div>
      </section>

      <section
        aria-label="How shellbri works"
        class="grid grid-cols-1 items-stretch gap-4 md:grid-cols-3"
      >
        <For each={FEATURES}>
          {(feature) => (
            <Card class="h-full gap-2">
              <header class="flex flex-col gap-1">
                <span class="font-mono text-[13px] leading-5 font-medium tracking-[0.4px] text-outline tabular-nums">
                  {feature.number}
                </span>
                <h2 class="font-body text-[17px] font-medium leading-6 text-on-surface">
                  {feature.title}
                </h2>
              </header>
              <p class="text-pretty text-base leading-7 text-on-surface-variant">
                {feature.body}
              </p>
            </Card>
          )}
        </For>
      </section>

      <Alert tone="info" icon="terminal">
        Outbound-only WebSocket relay on Cloudflare Workers. No inbound ports, SSH tunnels, or
        cloud file storage required.
      </Alert>
    </div>
  );
}
