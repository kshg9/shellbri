import { createSignal, Match, onMount, Switch } from "solid-js";
import { ApiError, api, providerLabel } from "../api";
import Alert from "../components/Alert";
import { Button, ButtonLink } from "../components/Button";
import { Card } from "../components/Card";
import Spinner from "../components/Spinner";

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
    <div class="mx-auto flex w-full max-w-lg flex-col">
      <Switch>
        <Match when={state().status === "loading"}>
          <div class="flex justify-center py-20">
            <Spinner class="h-8 w-8" />
          </div>
        </Match>

        <Match when={state().status === "error"}>
          <Card class="gap-4 p-8">
            <header class="flex flex-col gap-1">
              <span class="font-mono text-[13px] leading-5 font-medium uppercase tracking-[0.4px] text-outline">
                Device pairing
              </span>
              <h1 class="font-display text-[32px] font-medium leading-10 tracking-[-0.4px] text-on-surface">
                Invalid verification link
              </h1>
            </header>
            <Alert tone="error">
              {(state() as { status: "error"; message: string }).message}
            </Alert>
            <p class="text-[15px] leading-6 text-on-surface-variant">
              Run <code class="font-mono text-on-surface">shellbri connect</code> again to get a
              fresh code.
            </p>
            <div>
              <ButtonLink href="/console" variant="ghost" size="sm">
                Back to console
              </ButtonLink>
            </div>
          </Card>
        </Match>

        <Match when={state().status === "ready"}>
          {(() => {
            const info = () => (state() as { status: "ready"; info: DeviceInfo }).info;
            return (
              <Card class="gap-6 p-8">
                <header class="flex flex-col gap-1">
                  <span class="font-mono text-[13px] leading-5 font-medium uppercase tracking-[0.4px] text-outline">
                    Device pairing
                  </span>
                  <h1 class="font-display text-[32px] font-medium leading-10 tracking-[-0.4px] text-on-surface">
                    Verify device
                  </h1>
                  <p class="text-[15px] leading-6 text-on-surface-variant">
                    Signed in as{" "}
                    <span class="font-medium text-on-surface">{info().user.login}</span> via{" "}
                    {providerLabel(info().user.provider)}.
                  </p>
                </header>

                <p class="text-[15px] leading-6 text-on-surface">
                  Confirm this code matches the one shown in your terminal:
                </p>
                <div class="rounded-md border border-outline-variant bg-surface-lowest py-4 text-center font-mono text-4xl font-medium tracking-[0.2em] text-on-surface">
                  {info().code}
                </div>

                <p class="text-[15px] leading-6 text-on-surface">
                  <span class="font-medium">{info().deviceName}</span>{" "}
                  <span class="font-mono text-[13px] leading-5 text-outline">({info().platform})</span>
                </p>

                <Alert tone="warning">
                  Only approve if you just ran{" "}
                  <code class="font-mono">shellbri connect</code> on that machine.
                </Alert>

                <div class="flex gap-2">
                  <Button
                    variant="primary"
                    class="flex-1"
                    disabled={busy()}
                    onClick={() => void decide("approve")}
                  >
                    {busy() ? "Verifying..." : "Verify device"}
                  </Button>
                  <Button variant="ghost" disabled={busy()} onClick={() => void decide("deny")}>
                    Deny
                  </Button>
                </div>
              </Card>
            );
          })()}
        </Match>

        <Match when={state().status === "done"}>
          {(() => {
            const done = () =>
              state() as {
                status: "done";
                decision: "approve" | "deny";
                deviceName: string;
              };
            return (
              <Card class="gap-4 p-8">
                <header class="flex flex-col gap-1">
                  <span class="font-mono text-[13px] leading-5 font-medium uppercase tracking-[0.4px] text-outline">
                    Device pairing
                  </span>
                  <h1 class="font-display text-[32px] font-medium leading-10 tracking-[-0.4px] text-on-surface">
                    {done().decision === "approve" ? "Device verified" : "Device denied"}
                  </h1>
                </header>
                <Alert tone={done().decision === "approve" ? "success" : "info"}>
                  <span class="font-medium">{done().deviceName}</span>{" "}
                  {done().decision === "approve"
                    ? "is now paired with your account."
                    : "was not paired."}
                </Alert>
                <p class="text-[15px] leading-6 text-on-surface-variant">
                  You can close this tab and return to your terminal.
                </p>
                <div>
                  <ButtonLink href="/console" variant="primary" size="sm">
                    Go to console
                  </ButtonLink>
                </div>
              </Card>
            );
          })()}
        </Match>
      </Switch>
    </div>
  );
}
