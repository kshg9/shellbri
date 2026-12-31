import { Show } from "solid-js";
import type { SessionInfo } from "../api";
import { Button, ButtonLink } from "../components/Button";
import { Card, CardDescription, CardTitle } from "../components/Card";
import Icon from "../components/Icon";
import { useCopyFeedback } from "../lib/clipboard";

export default function Landing(props: { session: SessionInfo | null }) {
  const { copied, copy } = useCopyFeedback<boolean>();
  const mcpUrl = () => props.session?.mcpUrl ?? `${window.location.origin}/mcp`;

  return (
    <div class="flex flex-col gap-6">
      <section class="flex flex-col gap-4">
        <div class="flex flex-col gap-2">
          <p class="font-mono text-mono-sm text-ink-secondary">Remote MCP control plane</p>
          <div class="flex flex-col gap-1">
            <h1 class="font-headline text-headline-lg text-ink-primary">shellbri</h1>
            <p class="max-w-prose text-pretty font-body text-body-md text-ink-secondary">
              Give your AI client a single MCP endpoint and let it work on the machines you pair.
              The cloud only carries messages; commands and file access stay on your computer.
            </p>
          </div>
        </div>

        <div class="flex items-center gap-2">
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

      <Card>
        <header class="flex items-baseline justify-between gap-4">
          <CardTitle>MCP endpoint</CardTitle>
          <span class="font-mono text-mono-sm text-ink-secondary tabular-nums">OAuth 2.1</span>
        </header>
        <div class="flex flex-col items-stretch gap-2 sm:flex-row sm:items-center">
          <input
            readonly
            value={mcpUrl()}
            aria-label="MCP endpoint URL"
            class="h-10 min-w-0 flex-1 select-all rounded-[6px] border border-border bg-surface-recessed px-4 font-mono text-mono-md text-ink-primary tabular-nums transition-colors duration-[120ms] ease-out focus:border-ink-secondary focus:outline-none"
          />
          <Button
            variant="primary"
            size="md"
            class="w-full shrink-0 sm:w-[8.5rem]"
            onClick={() => void copy(mcpUrl(), true)}
          >
            <Icon name={copied() ? "check" : "copy"} class="h-4 w-4 text-ink-secondary" />
            <span aria-live="polite">{copied() ? "Copied" : "Copy URL"}</span>
          </Button>
        </div>
        <CardDescription>
          Paste this URL into your MCP client. It discovers OAuth automatically; no client ID or
          secret is needed.
        </CardDescription>
      </Card>

      <section class="flex items-center gap-2 rounded-md border border-border bg-surface-elevated px-4 py-4">
        <span class="shrink-0 font-mono text-mono-sm text-ink-secondary" aria-hidden="true">
          &gt;_
        </span>
        <p class="font-body text-body-sm text-ink-body">
          Outbound-only WebSocket relay on Cloudflare Workers. No inbound ports, SSH tunnels, or
          cloud file storage required.
        </p>
      </section>
    </div>
  );
}
