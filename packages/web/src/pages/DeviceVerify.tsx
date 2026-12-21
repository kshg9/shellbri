import { createSignal, Match, onMount, Show, Switch } from "solid-js";
import { ApiError, api, providerLabel } from "../api";

interface DeviceInfo {
  code: string;
  deviceName: string;
  platform: string;
  expiresAt: string;
  user: { login: string; provider: string };
}

type State =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; info: DeviceInfo }
  | { status: "done"; decision: "approve" | "deny"; deviceName: string };

export default function DeviceVerify() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code") ?? "";
  const binding = params.get("binding") ?? "";
  const [state, setState] = createSignal<State>({ status: "loading" });
  const [busy, setBusy] = createSignal(false);

  onMount(async () => {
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
  });

  const decide = async (decision: "approve" | "deny") => {
    const current = state();
    if (current.status !== "ready") return;
    setBusy(true);
    try {
      await api("/api/device", {
        method: "POST",
        body: JSON.stringify({ code, binding, decision }),
      });
      setState({ status: "done", decision, deviceName: current.info.deviceName });
    } catch (err) {
      setState({
        status: "error",
        message: err instanceof Error ? err.message : "Could not complete verification.",
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="mx-auto max-w-lg">
      <Switch>
        <Match when={state().status === "loading"}>
          <div class="flex justify-center py-20">
            <span class="loading loading-spinner loading-lg" />
          </div>
        </Match>

        <Match when={state().status === "error"}>
          <div class="card bg-base-100 shadow">
            <div class="card-body">
              <h1 class="card-title text-xl">Invalid verification link</h1>
              <div class="alert alert-error text-sm">
                {(state() as { status: "error"; message: string }).message}
              </div>
              <p class="text-sm text-base-content/70">
                Run <code class="font-mono">shellbri connect</code> again to get a fresh code.
              </p>
              <a class="btn btn-ghost btn-sm" href="/console">
                Back to console
              </a>
            </div>
          </div>
        </Match>

        <Match when={state().status === "ready"}>
          {(() => {
            const info = () => (state() as { status: "ready"; info: DeviceInfo }).info;
            return (
              <div class="card bg-base-100 shadow">
                <div class="card-body">
                  <h1 class="card-title text-xl">Verify device</h1>
                  <p class="text-sm text-base-content/70">
                    Signed in as <span class="font-medium">{info().user.login}</span> via{" "}
                    {providerLabel(info().user.provider)}.
                  </p>
                  <p class="text-sm">Confirm this code matches the one shown in your terminal:</p>
                  <div class="rounded-box bg-base-200 py-4 text-center font-mono text-3xl font-bold tracking-widest">
                    {info().code}
                  </div>
                  <p class="text-sm">
                    <span class="font-medium">{info().deviceName}</span>{" "}
                    <span class="text-base-content/60">({info().platform})</span>
                  </p>
                  <div class="alert alert-warning text-sm">
                    Only approve if you just ran <code class="font-mono">shellbri connect</code> on
                    that machine.
                  </div>
                  <div class="flex gap-2 pt-1">
                    <button
                      class="btn btn-primary flex-1"
                      disabled={busy()}
                      onClick={() => void decide("approve")}
                    >
                      {busy() ? "Verifying..." : "Verify device"}
                    </button>
                    <button
                      class="btn btn-ghost"
                      disabled={busy()}
                      onClick={() => void decide("deny")}
                    >
                      Deny
                    </button>
                  </div>
                </div>
              </div>
            );
          })()}
        </Match>

        <Match when={state().status === "done"}>
          {(() => {
            const done = () => state() as { status: "done"; decision: "approve" | "deny"; deviceName: string };
            return (
              <div class="card bg-base-100 shadow">
                <div class="card-body">
                  <Show
                    when={done().decision === "approve"}
                    fallback={<h1 class="card-title text-xl">Device denied</h1>}
                  >
                    <h1 class="card-title text-xl">Device verified</h1>
                  </Show>
                  <p class="text-sm">
                    <span class="font-medium">{done().deviceName}</span>{" "}
                    {done().decision === "approve"
                      ? "is now paired with your account."
                      : "was not paired."}
                  </p>
                  <p class="text-sm text-base-content/70">
                    You can close this tab and return to your terminal.
                  </p>
                  <a class="btn btn-primary btn-sm" href="/console">
                    Go to console
                  </a>
                </div>
              </div>
            );
          })()}
        </Match>
      </Switch>
    </div>
  );
}
