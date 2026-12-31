import { createSignal, onMount, Show, type Component } from "solid-js";
import { Dynamic } from "solid-js/web";
import { api, type SessionInfo } from "./api";
import AppShell, { type Page } from "./components/AppShell";
import { Card } from "./components/Card";
import Spinner from "./components/Spinner";
import AdminInvites from "./pages/AdminInvites";
import Consent from "./pages/Consent";
import Console from "./pages/Console";
import DeviceVerify from "./pages/DeviceVerify";
import Landing from "./pages/Landing";
import InviteRequiredPage from "./pages/InviteRequiredPage";
import Login from "./pages/Login";

function NotFound() {
  return (
    <div class="mx-auto flex w-full max-w-md flex-col">
      <Card class="items-center gap-3 p-8 text-center">
        <h1 class="font-headline text-page-title text-ink-primary">
          Page not found
        </h1>
        <p class="text-body-md text-ink-secondary">
          That page does not exist.
        </p>
        <a
          href="/"
          class="font-label text-label-md text-ink-primary underline decoration-border underline-offset-4 transition-colors hover:decoration-ink-secondary"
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
  const [labPage, setLabPage] = createSignal<Component | null>(null);

  const path = window.location.pathname;
  const isLab = import.meta.env.DEV && path === "/lab";
  const frameless =
    path === "/device" ||
    path === "/authorize" ||
    path === "/login" ||
    path === "/invite-required";

  onMount(async () => {
    if (import.meta.env.DEV && path === "/lab") {
      void import("./pages/Lab").then((module) => setLabPage(() => module.default));
    }
    try {
      setSession(await api<SessionInfo>("/api/session"));
    } catch {
      setSession(null);
    } finally {
      setLoading(false);
    }
  });

  const page: Page =
    path === "/console"
      ? "console"
      : path === "/admin" || path === "/admin/invites"
        ? "admin"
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
              : path === "/invite-required"
                ? "Invite required · shellbri"
                : path === "/authorize"
                  ? "Authorize · shellbri"
                  : isLab
                    ? "Lab · shellbri"
                    : "Not found · shellbri";

  return (
    <Show
      when={!loading()}
      fallback={
        <div
          class={`flex min-h-dvh items-center justify-center ${
            frameless || isLab ? "bg-canvas" : "bg-surface"
          }`}
        >
          <Spinner class="h-8 w-8" />
        </div>
      }
    >
      <Show
        when={isLab}
        fallback={
          frameless ? (
            path === "/login" ? (
              <Login session={session()} />
            ) : path === "/device" ? (
              <DeviceVerify />
            ) : path === "/invite-required" ? (
              <InviteRequiredPage />
            ) : (
              <Consent />
            )
          ) : (
            <AppShell session={session()} page={page}>
              {path === "/" ? (
                <Landing session={session()} />
              ) : path === "/console" ? (
                <Console session={session()} />
              ) : path === "/admin" || path === "/admin/invites" ? (
                <AdminInvites />
              ) : (
                <NotFound />
              )}
            </AppShell>
          )
        }
      >
        <Show
          when={labPage()}
          fallback={
            <div class="grid min-h-dvh place-items-center bg-canvas">
              <Spinner class="h-8 w-8" />
            </div>
          }
        >
          {(component) => <Dynamic component={component()} />}
        </Show>
      </Show>
    </Show>
  );
}
