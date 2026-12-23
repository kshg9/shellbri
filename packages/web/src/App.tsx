import { createSignal, onMount, Show } from "solid-js";
import { api, type SessionInfo } from "./api";
import AppShell, { type Page } from "./components/AppShell";
import { Card } from "./components/Card";
import Spinner from "./components/Spinner";
import AdminInvites from "./pages/AdminInvites";
import Consent from "./pages/Consent";
import Console from "./pages/Console";
import DeviceVerify from "./pages/DeviceVerify";
import Landing from "./pages/Landing";
import Login from "./pages/Login";

function NotFound() {
  return (
    <div class="mx-auto flex w-full max-w-md flex-col">
      <Card class="items-center gap-3 p-8 text-center">
        <h1 class="font-display text-[32px] font-medium leading-10 tracking-[-0.4px] text-on-surface">
          Page not found
        </h1>
        <p class="text-[15px] leading-6 text-on-surface-variant">
          That page does not exist.
        </p>
        <a
          href="/"
          class="font-body text-sm font-medium leading-5 tracking-[0.1px] text-on-surface underline decoration-outline-variant underline-offset-4 transition-colors hover:decoration-on-surface"
        >
          Go home
        </a>
      </Card>
    </div>
  );
}

export default function App() {
  const [session, setSession] = createSignal<SessionInfo | null>(null);
  const [loading, setLoading] = createSignal(true);

  onMount(async () => {
    try {
      setSession(await api<SessionInfo>("/api/session"));
    } catch {
      setSession(null);
    } finally {
      setLoading(false);
    }
  });

  const path = window.location.pathname;
  const page: Page =
    path === "/"
      ? "overview"
      : path === "/login"
        ? "login"
        : path === "/console"
          ? "console"
          : path === "/admin" || path === "/admin/invites"
            ? "admin"
            : path === "/device"
            ? "device"
            : path === "/authorize"
              ? "authorize"
              : "overview";

  document.title =
    path === "/"
      ? "shellbri · Remote MCP control plane"
      : path === "/console"
        ? "Console · shellbri"
        : path === "/admin" || path === "/admin/invites"
          ? "Admin · Invite links · shellbri"
          : path === "/login"
            ? "Sign in · shellbri"
            : path === "/device"
              ? "Verify device · shellbri"
              : path === "/authorize"
                ? "Authorize · shellbri"
                : "Not found · shellbri";

  return (
    <Show
      when={!loading()}
      fallback={
        <div class="flex min-h-screen items-center justify-center bg-surface">
          <Spinner class="h-8 w-8" />
        </div>
      }
    >
      <AppShell session={session()} page={page} minimal={path === "/login"}>
        {path === "/" ? (
          <Landing session={session()} />
        ) : path === "/login" ? (
          <Login session={session()} />
        ) : path === "/console" ? (
          <Console session={session()} />
        ) : path === "/admin" || path === "/admin/invites" ? (
          <AdminInvites />
        ) : path === "/device" ? (
          <DeviceVerify />
        ) : path === "/authorize" ? (
          <Consent />
        ) : (
          <NotFound />
        )}
      </AppShell>
    </Show>
  );
}
