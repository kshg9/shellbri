import { createEffect, createSignal, For, Match, Show, Switch } from "solid-js";
import { ApiError, api } from "../api";
import AuthFrame from "../components/AuthFrame";
import { Button } from "../components/Button";
import Icon from "../components/Icon";
import Spinner from "../components/Spinner";

export interface DeviceInfo {
  code: string;
  deviceName: string;
  platform: string;
  expiresAt: string;
  user: { login: string; provider: string };
}

export type DeviceVerifyState =
  | { status: "loading" }
  | { status: "error"; message: string; info?: DeviceInfo }
  | { status: "ready"; info: DeviceInfo }
  | { status: "done"; decision: "approve" | "deny"; info: DeviceInfo };

const CODE_CARD_CLASS =
  "flex w-full flex-col gap-3 rounded-[6px] border border-border bg-surface px-4 py-4";
const OPEN_CONSOLE_CLASS =
  "btn-graphite mt-6 inline-flex h-10 w-full items-center justify-center rounded-[6px] px-4 text-ui font-medium text-ink-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent";

function CodeTile(props: { char: string }) {
  return (
    <span
      class="flex h-9 w-8 items-center justify-center rounded-sm border border-border bg-surface-elevated"
      aria-hidden="true"
    >
      {props.char === " " ? "\u00a0" : props.char}
    </span>
  );
}

function CodeRow(props: { chars: string[] }) {
  return (
    <div
      class="flex items-center justify-between gap-1 font-mono text-[15px] leading-5 font-medium text-ink-primary tabular-nums"
      aria-label={`Device pairing code ${props.chars.slice(0, 4).join("")}-${props.chars
        .slice(4, 8)
        .join("")}`}
    >
      <For each={props.chars.slice(0, 4)}>{(char) => <CodeTile char={char} />}</For>
      <span class="px-0.5 text-ink-dim" aria-hidden="true">
        –
      </span>
      <For each={props.chars.slice(4, 8)}>{(char) => <CodeTile char={char} />}</For>
    </div>
  );
}

function codeChars(code: string): string[] {
  const raw = code
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase()
    .padEnd(8, " ")
    .slice(0, 8);
  return Array.from(raw);
}

export function DeviceVerifyView(props: {
  state: DeviceVerifyState;
  busy?: boolean;
  onApprove?: () => void;
  onDeny?: () => void;
  switchHref?: string;
}) {
  const readyInfo = () => {
    const current = props.state;
    return current.status === "ready" ? current.info : null;
  };
  const doneState = () => {
    const current = props.state;
    return current.status === "done" ? current : null;
  };
  const errorState = () => {
    const current = props.state;
    return current.status === "error" ? current : null;
  };
  const info = () => {
    const current = props.state;
    return "info" in current ? current.info : undefined;
  };
  const title = () => {
    const done = doneState();
    if (done) return done.decision === "approve" ? "Device paired" : "Device denied";
    if (errorState()) return "Verification failed";
    return "Approve device";
  };
  const meta = () => {
    const current = info();
    if (!current) return "Device pairing";
    return (
      <>
        <span class="font-mono text-ink-body">{current.user.login}</span>
        <span class="mx-1.5 text-ink-dim" aria-hidden="true">
          ·
        </span>
        <span class="font-mono">{current.deviceName} ({current.platform})</span>
      </>
    );
  };
  const switchHref = () => {
    if (props.switchHref) return props.switchHref;
    const next = `${window.location.pathname}${window.location.search}`;
    return `/login?next=${encodeURIComponent(next)}`;
  };

  const note = (
    <>
      Only approve if you just ran{" "}
      <code class="font-mono text-ink-body">shellbri connect</code> on that machine.
    </>
  );

  return (
    <AuthFrame title={title()} meta={meta()} note={note}>
      <Switch>
        <Match when={props.state.status === "loading"}>
          <div class={CODE_CARD_CLASS}>
            <div class="flex h-9 items-center justify-center">
              <Spinner class="h-5 w-5" />
            </div>
            <div class="flex items-center justify-between text-meta text-ink-secondary">
              <span>Checking code...</span>
              <span class="font-mono text-ink-body">Pending</span>
            </div>
          </div>
        </Match>

        <Match when={props.state.status === "ready"}>
          <div class="sb-fade-in flex w-full flex-col">
            <div class={CODE_CARD_CLASS}>
              <CodeRow chars={codeChars(readyInfo()?.code ?? "")} />
              <div class="flex items-center justify-between text-meta text-ink-secondary">
                <span>Check it matches your terminal.</span>
                <span class="font-mono text-ink-body">
                  {props.busy ? "Approving..." : "Pending"}
                </span>
              </div>
            </div>

            <Button
              variant="primary"
              class="mt-6 h-10 w-full rounded-[6px] text-ui"
              disabled={props.busy}
              onClick={() => props.onApprove?.()}
            >
              <Icon name="check" class="h-4 w-4" />
              {props.busy ? "Approving..." : "Approve device"}
            </Button>

            <div class="mt-4 flex w-full items-center justify-between text-ui text-ink-secondary">
              <div class="flex items-center gap-2">
                <button
                  type="button"
                  class="transition-colors hover:text-ink-primary disabled:pointer-events-none disabled:opacity-40"
                  disabled={props.busy}
                  onClick={() => props.onDeny?.()}
                >
                  Deny
                </button>
                <span class="text-ink-dim" aria-hidden="true">
                  ·
                </span>
                <a href={switchHref()} class="transition-colors hover:text-ink-primary">
                  Switch account
                </a>
              </div>
              <a href="/console" class="transition-colors hover:text-ink-primary">
                Console
              </a>
            </div>
          </div>
        </Match>

        <Match when={doneState()}>
          {(done) => (
            <div class="sb-fade-in flex w-full flex-col">
              <div class={CODE_CARD_CLASS}>
                <CodeRow chars={codeChars(done().info.code)} />
                <div class="flex items-center justify-between text-meta text-ink-secondary">
                  <span>
                    {done().decision === "approve"
                      ? "Device paired. You can return to your terminal."
                      : "No device was paired. You can close this tab."}
                  </span>
                  <span class="font-mono text-ink-body">
                    {done().decision === "approve" ? "Approved" : "Denied"}
                  </span>
                </div>
              </div>
              <a
                href="/console"
                class={OPEN_CONSOLE_CLASS}
              >
                Open console
              </a>
            </div>
          )}
        </Match>

        <Match when={errorState()}>
          {(failure) => (
            <div class="sb-fade-in flex w-full flex-col">
              <Show
                when={failure().info}
                fallback={
                  <div class="rounded-[6px] border border-border bg-surface px-4 py-3 text-ui text-ink-body">
                    {failure().message}
                  </div>
                }
              >
                {(failedInfo) => (
                  <div class={CODE_CARD_CLASS}>
                    <CodeRow chars={codeChars(failedInfo().code)} />
                    <div class="flex items-center justify-between gap-3 text-meta text-ink-secondary">
                      <span>{failure().message}</span>
                      <span class="font-mono text-ink-body">Failed</span>
                    </div>
                  </div>
                )}
              </Show>
              <a
                href="/console"
                class={OPEN_CONSOLE_CLASS}
              >
                Open console
              </a>
            </div>
          )}
        </Match>
      </Switch>
    </AuthFrame>
  );
}

export default function DeviceVerify() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code") ?? "";
  const binding = params.get("binding") ?? "";
  const [state, setState] = createSignal<DeviceVerifyState>({ status: "loading" });
  const [busy, setBusy] = createSignal(false);

  createEffect(
    () => undefined,
    () => {
      void (async () => {
        try {
          const info = await api<DeviceInfo>(
            `/api/device?code=${encodeURIComponent(code)}&binding=${encodeURIComponent(binding)}`
          );
          setState({ status: "ready", info });
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            const next = `${window.location.pathname}${window.location.search}`;
            window.location.replace(`/login?next=${encodeURIComponent(next)}`);
            return;
          }
          setState({
            status: "error",
            message: err instanceof Error ? err.message : "Invalid verification link.",
          });
        }
      })();
    },
  );

  const decide = async (decision: "approve" | "deny") => {
    const current = state();
    if (current.status !== "ready") return;
    setBusy(true);
    try {
      await api("/api/device", {
        method: "POST",
        body: JSON.stringify({ code, binding, decision }),
      });
      setState({ status: "done", decision, info: current.info });
    } catch (err) {
      setState({
        status: "error",
        message: err instanceof Error ? err.message : "Could not complete verification.",
        info: current.info,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <DeviceVerifyView
      state={state()}
      busy={busy()}
      onApprove={() => void decide("approve")}
      onDeny={() => void decide("deny")}
    />
  );
}
