import { createSignal, onMount, Show } from "solid-js";
import { api, providerLabel, type SessionInfo } from "./api";
import Landing from "./pages/Landing";
import Login from "./pages/Login";
import Console from "./pages/Console";
import DeviceVerify from "./pages/DeviceVerify";
import Consent from "./pages/Consent";

function Navbar(props: { session: SessionInfo | null }) {
  const signOut = async () => {
    try {
      await api("/api/logout", { method: "POST" });
    } finally {
      window.location.href = "/";
    }
  };

  return (
    <header class="navbar bg-base-100 shadow-sm">
      <div class="mx-auto flex w-full max-w-4xl items-center justify-between px-4">
        <a class="flex items-center gap-2 text-xl font-bold tracking-tight" href="/">
          <span class="inline-block h-2.5 w-2.5 rounded-full bg-primary" />
          shellbri
        </a>
        <Show when={props.session?.user}>
          {(user) => (
            <div class="flex items-center gap-3">
              <span class="hidden text-sm text-base-content/70 sm:inline">
                {user().login} · {providerLabel(user().provider)}
              </span>
              <a class="btn btn-ghost btn-sm" href="/console">
                Console
              </a>
              <button class="btn btn-ghost btn-sm" onClick={() => void signOut()}>
                Sign out
              </button>
            </div>
          )}
        </Show>
      </div>
    </header>
  );
}

function NotFound() {
  return (
    <div class="card mx-auto max-w-md bg-base-100 shadow">
      <div class="card-body items-center text-center">
        <h1 class="card-title">Page not found</h1>
        <p class="text-sm text-base-content/70">That page does not exist.</p>
        <a class="btn btn-primary btn-sm" href="/">
          Go home
        </a>
      </div>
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

  return (
    <div class="min-h-screen bg-base-200">
      <Navbar session={session()} />
      <main class="mx-auto w-full max-w-4xl px-4 py-8">
        <Show
          when={!loading()}
          fallback={
            <div class="flex justify-center py-24">
              <span class="loading loading-spinner loading-lg" />
            </div>
          }
        >
          {path === "/" ? (
            <Landing session={session()} />
          ) : path === "/login" ? (
            <Login session={session()} />
          ) : path === "/console" ? (
            <Console session={session()} />
          ) : path === "/device" ? (
            <DeviceVerify />
          ) : path === "/authorize" ? (
            <Consent />
          ) : (
            <NotFound />
          )}
        </Show>
      </main>
    </div>
  );
}
