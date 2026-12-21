export type Provider = "github" | "google";

export interface ProviderProfile {
  provider: Provider;
  /** The provider's stable numeric/string id for this person. */
  providerId: string;
  login: string;
  email: string | null;
}

/** A sign-in failure we can show to the user without leaking secrets. */
export class UpstreamAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpstreamAuthError";
  }
}

interface ProviderCredentials {
  clientId: string;
  clientSecret: string;
}

function credentialsFor(env: Env, provider: Provider): ProviderCredentials | null {
  const clientId = provider === "github" ? env.GITHUB_CLIENT_ID : env.GOOGLE_CLIENT_ID;
  const clientSecret =
    provider === "github" ? env.GITHUB_CLIENT_SECRET : env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export function isProviderConfigured(env: Env, provider: Provider): boolean {
  return credentialsFor(env, provider) !== null;
}

export function configuredProviders(env: Env): Provider[] {
  return (["github", "google"] as const).filter((provider) =>
    isProviderConfigured(env, provider)
  );
}

export function providerLabel(provider: Provider): string {
  return provider === "github" ? "GitHub" : "Google";
}

/** Must match the callback URL registered in the provider's OAuth app. */
export function callbackUrl(env: Env, provider: Provider): string {
  return `${new URL(env.MCP_RESOURCE).origin}/auth/${provider}/callback`;
}

export function buildAuthorizeUrl(
  provider: Provider,
  env: Env,
  params: { state: string; codeChallenge: string }
): string {
  const credentials = credentialsFor(env, provider);
  if (!credentials) {
    throw new Error(`${providerLabel(provider)} is not configured`);
  }

  const url = new URL(
    provider === "github"
      ? "https://github.com/login/oauth/authorize"
      : "https://accounts.google.com/o/oauth2/v2/auth"
  );
  url.searchParams.set("client_id", credentials.clientId);
  url.searchParams.set("redirect_uri", callbackUrl(env, provider));
  url.searchParams.set("state", params.state);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");

  if (provider === "github") {
    url.searchParams.set("scope", "read:user user:email");
  } else {
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "openid email profile");
    url.searchParams.set("prompt", "select_account");
  }

  return url.toString();
}

interface TokenResponse {
  access_token?: string;
  error?: string;
  error_description?: string;
}

export async function exchangeCode(
  provider: Provider,
  env: Env,
  params: { code: string; codeVerifier: string }
): Promise<string> {
  const credentials = credentialsFor(env, provider);
  if (!credentials) {
    throw new UpstreamAuthError(`${providerLabel(provider)} sign-in is not configured.`);
  }

  const body = new URLSearchParams({
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
    code: params.code,
    redirect_uri: callbackUrl(env, provider),
    code_verifier: params.codeVerifier,
  });
  if (provider === "google") {
    body.set("grant_type", "authorization_code");
  }

  const response = await fetch(
    provider === "github"
      ? "https://github.com/login/oauth/access_token"
      : "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
    }
  );
  const data = (await response.json().catch(() => ({}))) as TokenResponse;

  if (!response.ok || data.error || !data.access_token) {
    const reason = data.error ?? `HTTP ${response.status}`;
    throw new UpstreamAuthError(
      `${providerLabel(provider)} rejected the sign-in (${reason}).`
    );
  }
  return data.access_token;
}

export async function fetchProfile(
  provider: Provider,
  accessToken: string
): Promise<ProviderProfile> {
  if (provider === "github") {
    const headers = {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "shellbri",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    const response = await fetch("https://api.github.com/user", { headers });
    if (!response.ok) {
      throw new UpstreamAuthError(`GitHub user lookup failed (HTTP ${response.status}).`);
    }
    const user = (await response.json()) as {
      id?: number;
      login?: string;
      email?: string | null;
    };
    if (typeof user.id !== "number" || typeof user.login !== "string") {
      throw new UpstreamAuthError("GitHub returned an unexpected profile.");
    }

    let email = user.email ?? null;
    if (!email) {
      // A public profile email is often hidden; ask for the verified primary address.
      const emailResponse = await fetch("https://api.github.com/user/emails", { headers });
      if (emailResponse.ok) {
        const emails = (await emailResponse.json()) as Array<{
          email?: string;
          primary?: boolean;
          verified?: boolean;
        }>;
        const best =
          emails.find((entry) => entry.primary && entry.verified) ??
          emails.find((entry) => entry.verified);
        email = best?.email ?? null;
      }
    }

    return {
      provider,
      providerId: String(user.id),
      login: user.login,
      email,
    };
  }

  const response = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    throw new UpstreamAuthError(`Google user lookup failed (HTTP ${response.status}).`);
  }
  const user = (await response.json()) as {
    sub?: string;
    email?: string;
    name?: string;
  };
  if (typeof user.sub !== "string" || user.sub.length === 0) {
    throw new UpstreamAuthError("Google returned an unexpected profile.");
  }
  const email = typeof user.email === "string" ? user.email : null;
  const login =
    email ?? (typeof user.name === "string" && user.name ? user.name : `google-${user.sub}`);

  return {
    provider,
    providerId: user.sub,
    login,
    email,
  };
}
