import {
  AuthorizationError,
  CimdFetchError,
  authorizationErrorRedirect,
} from "@cloudflare/workers-oauth-provider";
import { escapeHtml, htmlResponse, page, redirectResponse } from "./html";
import { finishConsoleLogin, isConsoleLoginCallback } from "./login";
import {
  UpstreamAuthError,
  exchangeCode,
  fetchProfile,
  type Provider,
} from "./providers";
import { isAdminIdentity, isInviteOnly, maxUsersLimit } from "./invites";
import { createSession, sessionCookie } from "./session";
import { signInOrRegisterUser, type User } from "./users";

interface UpstreamData {
  verifier: string;
  provider: Provider;
}

/** GET /auth/:provider/callback: finish upstream sign-in and issue the MCP grant. */
export async function providerCallback(
  request: Request,
  env: Env,
  routeProvider: Provider
): Promise<Response> {
  // The same provider callback serves both MCP authorization and console login.
  // A matching login-state cookie identifies the console login flow.
  if (isConsoleLoginCallback(request)) {
    return finishConsoleLogin(request, env, routeProvider);
  }

  try {
    const oauth = env.OAUTH_PROVIDER;
    const url = new URL(request.url);
    const {
      request: original,
      data,
      headers,
    } = await oauth.finishUpstream<UpstreamData>(request);

    // The provider sent the user back with an error (they clicked cancel, etc.).
    if (url.searchParams.get("error")) {
      headers.set("Location", authorizationErrorRedirect(original, "access_denied"));
      return new Response(null, { status: 302, headers });
    }

    if (!data || data.provider !== routeProvider || typeof data.verifier !== "string") {
      throw new UpstreamAuthError(
        "This sign-in response does not match the provider that was started."
      );
    }
    const code = url.searchParams.get("code");
    if (!code) {
      throw new UpstreamAuthError("The sign-in provider did not return an authorization code.");
    }

    const accessToken = await exchangeCode(routeProvider, env, {
      code,
      codeVerifier: data.verifier,
    });
    const profile = await fetchProfile(routeProvider, accessToken);
    const result = await signInOrRegisterUser(env.DB, profile, {
      inviteOnly: isInviteOnly(env),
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
      return authFailurePage("Invite required", result.error, 403);
    }
    const user = result.user;
    const sessionToken = await createSession(env.DB, user.id);

    const { redirectTo } = await oauth.completeAuthorization({
      request: original,
      userId: user.id,
      metadata: { provider: user.provider, login: user.login },
      scope: original.scope,
      props: userProps(user),
    });

    headers.set("Location", redirectTo);
    headers.append("Set-Cookie", sessionCookie(request, sessionToken));
    return new Response(null, { status: 302, headers });
  } catch (error) {
    if (error instanceof UpstreamAuthError) {
      return authFailurePage("Sign-in failed", error.message);
    }
    return renderAuthError(error);
  }
}

/** The object stored encrypted in the grant and delivered as ctx.props to /mcp. */
export function userProps(user: User): User {
  return {
    id: user.id,
    login: user.login,
    email: user.email,
    provider: user.provider,
  };
}

function renderAuthError(error: unknown): Response {
  if (error instanceof AuthorizationError) {
    if (error.redirectTo) {
      return redirectResponse(error.redirectTo);
    }
    return authFailurePage("Authorization error", error.description);
  }
  if (error instanceof CimdFetchError) {
    console.warn("Client metadata fetch failed", error.metadataUrl, error.detail);
    return authFailurePage(
      "Authorization error",
      "This app could not be verified. Try starting again from your app."
    );
  }
  throw error;
}

function authFailurePage(title: string, message: string, status = 400): Response {
  return htmlResponse(
    page(
      title,
      `<h1>${escapeHtml(title)}</h1>
       <p class="error">${escapeHtml(message)}</p>
       <p class="muted">Close this tab and start again from your app.</p>`
    ),
    status
  );
}
