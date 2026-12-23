import { clearCookie, readCookie, serializeCookie } from "./cookies";
import { randomToken, sha256Base64Url } from "./crypto";
import { escapeHtml, htmlResponse, page, redirectResponse } from "./html";
import {
  UpstreamAuthError,
  buildAuthorizeUrl,
  exchangeCode,
  fetchProfile,
  isProviderConfigured,
  providerLabel,
  type Provider,
} from "./providers";
import { isAdminIdentity, isInviteOnly, maxUsersLimit } from "./invites";
import { createSession, sessionCookie } from "./session";
import { signInOrRegisterUser } from "./users";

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
  return next;
}

/** GET /login/:provider: start a console session login (separate from MCP consent). */
export async function startConsoleLogin(
  request: Request,
  env: Env,
  provider: Provider
): Promise<Response> {
  if (!isProviderConfigured(env, provider)) {
    return loginErrorPage(
      "Sign-in unavailable",
      `${providerLabel(provider)} sign-in is not configured.`,
      503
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
    return loginErrorPage("Sign-in failed", "The sign-in state did not match. Start again.");
  }

  const raw = await env.OAUTH_KV.get(`console-login:${state}`);
  await env.OAUTH_KV.delete(`console-login:${state}`);

  if (!raw) {
    return loginErrorPage("Sign-in expired", "This sign-in attempt expired. Start again.");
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
    return loginErrorPage("Sign-in failed", "The sign-in state was invalid. Start again.");
  }

  if (record.provider !== routeProvider) {
    return loginErrorPage("Sign-in failed", "The sign-in provider did not match. Start again.");
  }

  const providerError = url.searchParams.get("error");
  if (providerError) {
    const headers = new Headers();
    headers.append("Set-Cookie", clearStateCookie);
    return redirectResponse(`/login?error=${encodeURIComponent(providerError)}`, headers);
  }

  const code = url.searchParams.get("code");
  if (!code) {
    return loginErrorPage("Sign-in failed", "The provider did not return an authorization code.");
  }

  try {
    const accessToken = await exchangeCode(routeProvider, env, {
      code,
      codeVerifier: record.verifier,
    });
    const profile = await fetchProfile(routeProvider, accessToken);
    const result = await signInOrRegisterUser(env.DB, profile, {
      inviteOnly: isInviteOnly(env),
      inviteToken: record.invite,
      maxUsers: maxUsersLimit(env),
      isAdmin: isAdminIdentity(
        {
          login: profile.login,
          provider: profile.provider,
          githubId: profile.provider === "github" ? profile.providerId : null,
        },
        env
      ),
    });
    if (!result.ok) {
      const response = loginErrorPage("Invite required", result.error, 403);
      response.headers.append("Set-Cookie", clearStateCookie);
      return response;
    }
    const sessionToken = await createSession(env.DB, result.user.id);

    const headers = new Headers();
    headers.append("Set-Cookie", clearStateCookie);
    headers.append("Set-Cookie", sessionCookie(request, sessionToken));
    return redirectResponse(safeNextPath(record.next), headers);
  } catch (error) {
    if (error instanceof UpstreamAuthError) {
      return loginErrorPage("Sign-in failed", error.message);
    }
    console.error("Console sign-in failed", error);
    return loginErrorPage("Sign-in failed", "Something went wrong while signing in. Try again.", 500);
  }
}

function loginErrorPage(title: string, message: string, status = 400): Response {
  return htmlResponse(
    page(
      title,
      `<h1>${escapeHtml(title)}</h1>
       <p class="error">${escapeHtml(message)}</p>
       <p><a href="/login">Try signing in again</a></p>`
    ),
    status
  );
}
