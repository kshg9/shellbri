import { For, Show } from "solid-js";
import type { SessionInfo } from "../api";

const FEATURES = [
  {
    title: "One MCP URL",
    body: "Add a single endpoint to your AI client. OAuth discovery, sign-in, and consent happen in the browser.",
  },
  {
    title: "Pair your machines",
    body: "Run shellbri connect on a laptop or server, confirm an 8-character code, and it stays connected over an outbound WebSocket.",
  },
  {
    title: "Tools run locally",
    body: "Read and edit files, search with fd and ripgrep, and run commands or long-lived processes on your own hardware.",
  },
];

export default function Landing(props: { session: SessionInfo | null }) {
  return (
    <div class="space-y-8">
      <section class="hero rounded-box bg-base-100 shadow">
        <div class="hero-content py-14 text-center">
          <div class="max-w-2xl">
            <div class="badge badge-outline mb-4">Remote MCP control plane</div>
            <h1 class="text-4xl font-bold tracking-tight sm:text-5xl">shellbri</h1>
            <p class="py-5 text-base text-base-content/70">
              Give your AI client a single MCP endpoint and let it work on the machines you
              pair. The cloud only carries messages; commands and file access stay on your
              computer.
            </p>
            <div class="flex justify-center gap-3">
              <Show
                when={props.session?.user}
                fallback={
                  <a class="btn btn-primary" href="/login">
                    Sign in
                  </a>
                }
              >
                <a class="btn btn-primary" href="/console">
                  Open console
                </a>
              </Show>
              <a class="btn btn-ghost" href="https://github.com/" target="_blank" rel="noreferrer">
                Self-hosted
              </a>
            </div>
          </div>
        </div>
      </section>

      <div class="grid gap-4 md:grid-cols-3">
        <For each={FEATURES}>
          {(feature) => (
            <div class="card bg-base-100 shadow-sm">
              <div class="card-body">
                <h2 class="card-title text-base">{feature.title}</h2>
                <p class="text-sm text-base-content/70">{feature.body}</p>
              </div>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}
