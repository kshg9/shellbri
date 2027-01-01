import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomToken, sha256Base64Url, sha256Hex } from "../src/crypto";
import { safeNextPath } from "../src/login";

const BASE = "http://localhost:8787";
const REDIRECT_URI = "http://localhost:9999/callback";
const CLIENT_STATE = "client-state-123";

type Jar = Map<string, string>;

function getSetCookies(response: Response): string[] {
  const headers = response.headers as Headers & {
    getSetCookie?: () => string[];
    getAll?: (name: string) => string[];
  };
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  if (typeof headers.getAll === "function") return headers.getAll("Set-Cookie");
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

function storeCookies(response: Response, jar: Jar): void {
  for (const cookie of getSetCookies(response)) {
    const [pair = ""] = cookie.split(";");
    const index = pair.indexOf("=");
    const name = pair.slice(0, index);
    const value = pair.slice(index + 1);
    if (!value || /Max-Age=0/i.test(cookie)) jar.delete(name);
    else jar.set(name, value);
  }
}

function cookieHeader(jar: Jar): string {
  return Array.from(jar.entries())
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

async function request(jar: Jar, pathOrUrl: string, init: RequestInit = {}): Promise<Response> {
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${BASE}${pathOrUrl}`;
  const headers = new Headers(init.headers);
  const cookies = cookieHeader(jar);
  if (cookies) headers.set("Cookie", cookies);
  const response = await SELF.fetch(url, { redirect: "manual", ...init, headers });
  storeCookies(response, jar);
  return response;
}

async function registerClient(): Promise<string> {
  const response = await SELF.fetch(`${BASE}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Test MCP client",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { client_id: string };
  return body.client_id;
}

async function startAuthorization(jar: Jar, clientId: string) {
  const verifier = randomToken(32);
  const challenge = await sha256Base64Url(verifier);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    state: CLIENT_STATE,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "mcp",
  });
  const response = await request(jar, `/api/authorize?${params.toString()}`);
  return { verifier, challenge, response };
}

function extractHandle(body: unknown): string {
  const handle = (body as { handle?: string }).handle;
  expect(handle).toBeTruthy();
  return handle!;
}

async function submitConsent(
  jar: Jar,
  handle: string,
  decision: string,
  scopes = ["mcp"]
): Promise<Response> {
  return request(jar, "/api/authorize", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE },
    body: JSON.stringify({ handle, decision, scopes }),
  });
}

async function redirectOf(response: Response): Promise<URL> {
  expect(response.status).toBe(200);
  const body = (await response.json()) as { redirect?: string };
  expect(body.redirect).toBeTruthy();
  return new URL(body.redirect!);
}

async function exchangeCode(clientId: string, code: string, verifier: string): Promise<string> {
  const response = await SELF.fetch(`${BASE}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
      client_id: clientId,
      code_verifier: verifier,
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { access_token: string };
  return body.access_token;
}

function parseMcpText(text: string): string {
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  const payload = dataLine ? dataLine.slice(5).trim() : text;
  const message = JSON.parse(payload) as { result?: { content?: Array<{ text?: string }> } };
  return message.result?.content?.[0]?.text ?? "";
}

async function ping(accessToken: string): Promise<string> {
  const response = await SELF.fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "ping", arguments: {} },
    }),
  });
  expect(response.status).toBe(200);
  return parseMcpText(await response.text());
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("human sign-in and MCP authorization", () => {
  it("walks through consent, GitHub sign-in, token exchange and an authenticated ping", async () => {
    const clientId = await registerClient();
    const jar: Jar = new Map();

    const { verifier, response: pageResponse } = await startAuthorization(jar, clientId);
    expect(pageResponse.status).toBe(200);
    const consent = (await pageResponse.json()) as {
      handle: string;
      clientName: string;
      providers: string[];
      redirectIsLoopback: boolean;
      scope: string[];
    };
    expect(consent.clientName).toBe("Test MCP client");
    expect(consent.providers).toEqual(["github", "google"]);
    expect(consent.redirectIsLoopback).toBe(true);
    expect(consent.scope).toEqual(["mcp"]);
    const handle = extractHandle(consent);

    // Choosing a provider consumes consent and redirects to GitHub.
    const startGithub = await submitConsent(jar, handle, "github");
    const githubLocation = await redirectOf(startGithub);
    expect(`${githubLocation.origin}${githubLocation.pathname}`).toBe(
      "https://github.com/login/oauth/authorize"
    );
    expect(githubLocation.searchParams.get("client_id")).toBe("test-github-client-id");
    expect(githubLocation.searchParams.get("redirect_uri")).toBe(`${BASE}/auth/github/callback`);
    // The server uses its own PKCE pair with GitHub (separate from the MCP client's).
    const upstreamChallenge = githubLocation.searchParams.get("code_challenge")!;
    expect(upstreamChallenge).toHaveLength(43);
    expect(githubLocation.searchParams.get("code_challenge_method")).toBe("S256");
    expect(githubLocation.searchParams.get("scope")).toBe("read:user user:email");
    const upstreamState = githubLocation.searchParams.get("state")!;
    expect(upstreamState.length).toBeGreaterThan(20);

    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM users").first<{ count: number }>()
    ).toEqual({ count: 0 });

    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        calls.push(url);
        if (url === "https://github.com/login/oauth/access_token") {
          const body = new URLSearchParams(String(init?.body));
          expect(body.get("code")).toBe("gh-code");
          expect(await sha256Base64Url(body.get("code_verifier")!)).toBe(upstreamChallenge);
          expect(body.get("client_secret")).toBe("test-github-client-secret");
          return Response.json({ access_token: "gh-access-token", token_type: "bearer" });
        }
        if (url === "https://api.github.com/user") {
          const headers = new Headers(init?.headers);
          expect(headers.get("Authorization")).toBe("Bearer gh-access-token");
          return Response.json({ id: 12345, login: "octocat", email: null });
        }
        if (url === "https://api.github.com/user/emails") {
          return Response.json([
            { email: "octocat@example.com", primary: true, verified: true },
          ]);
        }
        throw new Error(`Unexpected outbound fetch: ${url}`);
      })
    );

    const callback = await request(
      jar,
      `/auth/github/callback?code=gh-code&state=${encodeURIComponent(upstreamState)}`
    );
    expect(callback.status).toBe(302);
    const clientRedirect = new URL(callback.headers.get("Location")!);
    expect(`${clientRedirect.origin}${clientRedirect.pathname}`).toBe(REDIRECT_URI);
    expect(clientRedirect.searchParams.get("state")).toBe(CLIENT_STATE);
    const code = clientRedirect.searchParams.get("code")!;
    expect(code.length).toBeGreaterThan(10);
    expect(jar.has("shellbri_session")).toBe(true);
    expect(calls).toEqual([
      "https://github.com/login/oauth/access_token",
      "https://api.github.com/user",
      "https://api.github.com/user/emails",
    ]);

    const user = await env.DB.prepare(
      "SELECT id, github_id, google_id, login, email FROM users"
    ).first<{
      id: string;
      github_id: string;
      google_id: string | null;
      login: string;
      email: string;
    }>();
    expect(user).toMatchObject({
      github_id: "12345",
      google_id: null,
      login: "octocat",
      email: "octocat@example.com",
    });
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM console_sessions").first<{
        count: number;
      }>()
    ).toEqual({ count: 1 });

    const accessToken = await exchangeCode(clientId, code, verifier);
    expect(await ping(accessToken)).toBe("pong (signed in as octocat via github)");
  });

  it("signs in with Google and reports that provider", async () => {
    const clientId = await registerClient();
    const jar: Jar = new Map();
    const { verifier, response } = await startAuthorization(jar, clientId);
    const handle = extractHandle(await response.json());

    const startGoogle = await submitConsent(jar, handle, "google");
    const googleLocation = await redirectOf(startGoogle);
    expect(`${googleLocation.origin}${googleLocation.pathname}`).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth"
    );
    expect(googleLocation.searchParams.get("client_id")).toBe("test-google-client-id");
    expect(googleLocation.searchParams.get("redirect_uri")).toBe(`${BASE}/auth/google/callback`);
    const upstreamChallenge = googleLocation.searchParams.get("code_challenge")!;
    expect(upstreamChallenge).toHaveLength(43);
    expect(googleLocation.searchParams.get("code_challenge_method")).toBe("S256");
    expect(googleLocation.searchParams.get("scope")).toBe("openid email profile");
    const upstreamState = googleLocation.searchParams.get("state")!;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://oauth2.googleapis.com/token") {
          const body = new URLSearchParams(String(init?.body));
          expect(body.get("grant_type")).toBe("authorization_code");
          expect(await sha256Base64Url(body.get("code_verifier")!)).toBe(upstreamChallenge);
          expect(body.get("client_secret")).toBe("test-google-client-secret");
          return Response.json({ access_token: "google-access-token" });
        }
        if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
          const headers = new Headers(init?.headers);
          expect(headers.get("Authorization")).toBe("Bearer google-access-token");
          return Response.json({
            sub: "google-1",
            email: "ada@gmail.com",
            email_verified: true,
            name: "Ada",
          });
        }
        throw new Error(`Unexpected outbound fetch: ${url}`);
      })
    );

    const callback = await request(
      jar,
      `/auth/google/callback?code=google-code&state=${encodeURIComponent(upstreamState)}`
    );
    expect(callback.status).toBe(302);
    const clientRedirect = new URL(callback.headers.get("Location")!);
    expect(`${clientRedirect.origin}${clientRedirect.pathname}`).toBe(REDIRECT_URI);
    const code = clientRedirect.searchParams.get("code")!;

    const user = await env.DB.prepare(
      "SELECT github_id, google_id, login, email FROM users"
    ).first<{ github_id: string | null; google_id: string; login: string; email: string }>();
    expect(user).toEqual({
      github_id: null,
      google_id: "google-1",
      login: "ada@gmail.com",
      email: "ada@gmail.com",
    });

    const accessToken = await exchangeCode(clientId, code, verifier);
    expect(await ping(accessToken)).toBe("pong (signed in as ada@gmail.com via google)");
  });

  it("lets a browser with a session approve a new client without another provider redirect", async () => {
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await env.DB.prepare(
      `INSERT INTO users (id, github_id, google_id, login, email, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind("user-1", "999", null, "ada", "ada@example.com", now, now)
      .run();
    const rawToken = "session-token-for-test";
    await env.DB.prepare(
      `INSERT INTO console_sessions (token_hash, user_id, expires_at, created_at)
       VALUES (?, ?, ?, ?)`
    )
      .bind(await sha256Hex(rawToken), "user-1", expiresAt, now)
      .run();

    const jar: Jar = new Map([["shellbri_session", rawToken]]);
    const clientId = await registerClient();
    const { response } = await startAuthorization(jar, clientId);
    expect(response.status).toBe(200);
    const consent = (await response.json()) as {
      handle: string;
      user: { login: string } | null;
      providers: string[];
    };
    expect(consent.user?.login).toBe("ada");
    expect(consent.providers).toEqual(["github", "google"]);
    const handle = extractHandle(consent);

    const approved = await submitConsent(jar, handle, "approve");
    const redirect = await redirectOf(approved);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT_URI);
    expect(redirect.searchParams.get("state")).toBe(CLIENT_STATE);
    expect(redirect.searchParams.get("code")).toBeTruthy();
  });

  it("denies consent with access_denied back to the client", async () => {
    const clientId = await registerClient();
    const jar: Jar = new Map();
    const { response } = await startAuthorization(jar, clientId);
    const handle = extractHandle(await response.json());

    const denied = await submitConsent(jar, handle, "deny");
    const redirect = await redirectOf(denied);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT_URI);
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("state")).toBe(CLIENT_STATE);
  });

  it("forwards a provider error at the callback as access_denied", async () => {
    const clientId = await registerClient();
    const jar: Jar = new Map();
    const { response } = await startAuthorization(jar, clientId);
    const handle = extractHandle(await response.json());
    const startGithub = await submitConsent(jar, handle, "github");
    const upstreamState = (await redirectOf(startGithub)).searchParams.get("state")!;

    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const callback = await request(
      jar,
      `/auth/github/callback?error=access_denied&state=${encodeURIComponent(upstreamState)}`
    );
    expect(callback.status).toBe(302);
    const redirect = new URL(callback.headers.get("Location")!);
    expect(redirect.searchParams.get("error")).toBe("access_denied");
    expect(redirect.searchParams.get("state")).toBe(CLIENT_STATE);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("safeNextPath", () => {
  it("allows same-origin paths with query and hash", () => {
    expect(safeNextPath("/console")).toBe("/console");
    expect(safeNextPath("/authorize?client_id=abc&state=1#top")).toBe(
      "/authorize?client_id=abc&state=1#top"
    );
  });

  it("rejects javascript:, protocol-relative, backslash, and control-char redirects", () => {
    expect(safeNextPath(null)).toBe("/console");
    expect(safeNextPath("javascript:alert(document.domain)")).toBe("/console");
    expect(safeNextPath("https://evil.com/phish")).toBe("/console");
    expect(safeNextPath("//evil.com")).toBe("/console");
    expect(safeNextPath("/\\evil.com")).toBe("/console");
    expect(safeNextPath("/\t/evil.com")).toBe("/console");
    expect(safeNextPath("/\n/evil.com")).toBe("/console");
    expect(safeNextPath("/\x7f/evil.com")).toBe("/console");
  });

  it("rejects paths that only become protocol-relative after normalisation", () => {
    for (const next of ["/..//evil.com", "/.//evil.com", "/%2e%2e//evil.com", "/a/..//evil.com"]) {
      expect(safeNextPath(next)).toBe("/console");
    }
  });
});
