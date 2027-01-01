import { clearCookie, readCookie, serializeCookie } from "./cookies";
import { randomToken, sha256Base64Url } from "./crypto";
import { errorPage, redirectResponse } from "./html";
import {
  UpstreamAuthError,
  buildAuthorizeUrl,
  exchangeCode,
  fetchProfile,
  isProviderConfigured,
  providerLabel,
  type Provider,
} from "./providers";
import { createSession, sessionCookie } from "./session";
import { signInOptions, signInOrRegisterUser } from "./users";

const LOGIN_STATE_COOKIE = "shellbri_login_state";
const LOGIN_TTL_SECONDS = 10 * 60;

interface ConsoleLoginRecord {
  provider: Provider;
  verifier: string;
  next: string;
  invite?: string;
}

/** Only allow redirects back to a path on this site. */
export function safeNextPath(next: string | null): string {
  if (!next || next.length > 2000) return "/console";
  if (!next.startsWith("/") || next.startsWith("//") || next.includes("\\")) return "/console";
  if (/[\u0000-\u001f\u007f]/.test(next)) return "/console";
  try {
    const base = "https://shellbri.invalid";
    const parsed = new URL(next, base);
    if (parsed.origin !== base || parsed.pathname.startsWith("//")) return "/console";
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/console";
  }
}

/** GET /login/:provider: start a console session login (separate from MCP consent). */
export async function startConsoleLogin(
  request: Request,
  env: Env,
  provider: Provider
): Promise<Response> {
  if (!isProviderConfigured(env, provider)) {
    return errorPage(
      "Sign-in unavailable",
      `${providerLabel(provider)} sign-in is not configured.`,
      503,
      "/login",
      "Try signing in again"
    );
  }

  const url = new URL(request.url);
  const next = safeNextPath(url.searchParams.get("next"));
  const invite = url.searchParams.get("invite")?.trim() || undefined;
  const state = randomToken(16);
  const verifier = randomToken(32);
  const record: ConsoleLoginRecord = { provider, verifier, next, ...(invite ? { invite } : {}) };
  await env.OAUTH_KV.put(`console-login:${state}`, JSON.stringify(record), {
    expirationTtl: LOGIN_TTL_SECONDS,
  });

  const headers = new Headers();
  headers.append(
    "Set-Cookie",
    serializeCookie(LOGIN_STATE_COOKIE, state, request, {
      maxAgeSeconds: LOGIN_TTL_SECONDS,
    })
  );
  headers.set("Location", buildAuthorizeUrl(provider, env, {
    state,
    codeChallenge: await sha256Base64Url(verifier),
  }));
  headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 302, headers });
}

/** True when the provider callback belongs to a console login started above. */
export function isConsoleLoginCallback(request: Request): boolean {
  const state = new URL(request.url).searchParams.get("state");
  const cookieState = readCookie(request.headers.get("Cookie"), LOGIN_STATE_COOKIE);
  return Boolean(state && cookieState && state === cookieState);
}

/** Handles /auth/:provider/callback when the state cookie belongs to a console login. */
export async function finishConsoleLogin(
  request: Request,
  env: Env,
  routeProvider: Provider
): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const cookieState = readCookie(request.headers.get("Cookie"), LOGIN_STATE_COOKIE);
  const clearStateCookie = clearCookie(LOGIN_STATE_COOKIE, request);

  if (!state || state !== cookieState) {
    return errorPage("Sign-in failed", "The sign-in state did not match. Start again.", 400, "/login", "Try signing in again");
  }

  const raw = await env.OAUTH_KV.get(`console-login:${state}`);
  await env.OAUTH_KV.delete(`console-login:${state}`);

  if (!raw) {
    return errorPage("Sign-in expired", "This sign-in attempt expired. Start again.", 400, "/login", "Try signing in again");
  }

  let record: ConsoleLoginRecord;
  try {
    const parsed = JSON.parse(raw) as Partial<ConsoleLoginRecord>;
    if (
      (parsed.provider !== "github" && parsed.provider !== "google") ||
      typeof parsed.verifier !== "string" ||
      typeof parsed.next !== "string"
    ) {
      throw new Error("Invalid login record");
    }
    record = {
      provider: parsed.provider,
      verifier: parsed.verifier,
      next: parsed.next,
      ...(typeof parsed.invite === "string" && parsed.invite ? { invite: parsed.invite } : {}),
    };
  } catch {
    return errorPage("Sign-in failed", "The sign-in state was invalid. Start again.", 400, "/login", "Try signing in again");
  }

  if (record.provider !== routeProvider) {
    return errorPage("Sign-in failed", "The sign-in provider did not match. Start again.", 400, "/login", "Try signing in again");
  }

  const providerError = url.searchParams.get("error");
  if (providerError) {
    const headers = new Headers();
    headers.append("Set-Cookie", clearStateCookie);
    return redirectResponse(`/login?error=${encodeURIComponent(providerError)}`, headers);
  }

  const code = url.searchParams.get("code");
  if (!code) {
    return errorPage("Sign-in failed", "The provider did not return an authorization code.", 400, "/login", "Try signing in again");
  }

  try {
    const accessToken = await exchangeCode(routeProvider, env, {
      code,
      codeVerifier: record.verifier,
    });
    const profile = await fetchProfile(routeProvider, accessToken);
    const result = await signInOrRegisterUser(
      env.DB,
      profile,
      signInOptions(env, profile, record.invite)
    );
    if (!result.ok) {
      const headers = new Headers();
      headers.append("Set-Cookie", clearStateCookie);
      return redirectResponse(
        `/invite-required?reason=${encodeURIComponent(result.error)}`,
        headers
      );
    }
    const sessionToken = await createSession(env.DB, result.user.id);

    const headers = new Headers();
    headers.append("Set-Cookie", clearStateCookie);
    headers.append("Set-Cookie", sessionCookie(request, sessionToken));
    return redirectResponse(safeNextPath(record.next), headers);
  } catch (error) {
    if (error instanceof UpstreamAuthError) {
      return errorPage("Sign-in failed", error.message, 400, "/login", "Try signing in again");
    }
    console.error("Console sign-in failed", error);
    return errorPage("Sign-in failed", "Something went wrong while signing in. Try again.", 500, "/login", "Try signing in again");
  }
}
