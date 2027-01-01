import { env, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { randomToken, sha256Base64Url, sha256Hex } from "../src/crypto";

const BASE = "http://localhost:8787";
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

async function request(jar: Jar, pathOrUrl: string, init: RequestInit = {}): Promise<Response> {
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${BASE}${pathOrUrl}`;
  const headers = new Headers(init.headers);
  const cookies = Array.from(jar.entries())
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
  if (cookies) headers.set("Cookie", cookies);
  const response = await SELF.fetch(url, { redirect: "manual", ...init, headers });
  storeCookies(response, jar);
  return response;
}

async function createUserAndSession(login = "ada"): Promise<{ userId: string; token: string }> {
  const now = new Date().toISOString();
  const userId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO users (id, github_id, google_id, login, email, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(userId, "999", null, login, `${login}@example.com`, now, now)
    .run();

  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  await env.DB.prepare(
    `INSERT INTO console_sessions (token_hash, user_id, expires_at, created_at)
     VALUES (?, ?, ?, ?)`
  )
    .bind(await sha256Hex(token), userId, expiresAt, now)
    .run();

  return { userId, token };
}

async function startPairing(name = "my laptop") {
  const verifier = randomToken(32);
  const challenge = await sha256Base64Url(verifier);
  const response = await SELF.fetch(`${BASE}/device/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: "shellbri-cli",
      name,
      platform: "linux-x64",
      protocolVersion: 1,
      code_challenge: challenge,
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    user_code: string;
    device_code: string;
    verification_uri: string;
    expires_in: number;
    interval: number;
  };
  const verification = new URL(body.verification_uri);
  return {
    ...body,
    verifier,
    challenge,
    code: verification.searchParams.get("code")!,
    binding: verification.searchParams.get("binding")!,
  };
}

async function pollPairing(deviceCode: string, verifier: string): Promise<Response> {
  return SELF.fetch(`${BASE}/device/poll`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ device_code: deviceCode, code_verifier: verifier }),
  });
}

async function decide(
  jar: Jar,
  code: string,
  binding: string,
  decision: "approve" | "deny"
): Promise<Response> {
  return request(jar, "/api/device", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: BASE,
    },
    body: JSON.stringify({ code, binding, decision }),
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("device pairing and console", () => {
  it("pairs a CLI device through the browser and revokes it", async () => {
    const { userId, token } = await createUserAndSession();
    const jar: Jar = new Map([["shellbri_session", token]]);
    const pairing = await startPairing("my laptop");

    expect(pairing.user_code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(pairing.code).toBe(pairing.user_code);
    expect(pairing.expires_in).toBe(600);
    expect(pairing.interval).toBe(2);
    expect(pairing.binding.length).toBeGreaterThan(20);

    // The CLI sees pending until the browser approves.
    const pending = await pollPairing(pairing.device_code, pairing.verifier);
    expect(pending.status).toBe(200);
    expect(await pending.json()).toMatchObject({ status: "pending" });

    const page = await request(
      jar,
      `/api/device?code=${encodeURIComponent(pairing.code)}&binding=${encodeURIComponent(pairing.binding)}`
    );
    expect(page.status).toBe(200);
    const info = (await page.json()) as {
      code: string;
      deviceName: string;
      platform: string;
      user: { login: string };
    };
    expect(info.code).toBe(pairing.user_code);
    expect(info.deviceName).toBe("my laptop");
    expect(info.platform).toBe("linux-x64");
    expect(info.user.login).toBe("ada");

    const approved = await decide(jar, pairing.code, pairing.binding, "approve");
    expect(approved.status).toBe(200);
    expect(await approved.json()).toEqual({ ok: true, decision: "approve" });

    const poll = await pollPairing(pairing.device_code, pairing.verifier);
    expect(poll.status).toBe(200);
    const result = (await poll.json()) as {
      status: string;
      device_id: string;
      credential: string;
      name: string;
      platform: string;
    };
    expect(result.status).toBe("approved");
    expect(result.name).toBe("my laptop");
    expect(result.platform).toBe("linux-x64");
    expect(result.credential.length).toBeGreaterThan(30);

    const device = await env.DB.prepare(
      `SELECT user_id, name, platform, token_hash, protocol_version, revoked_at
         FROM devices WHERE id = ?`
    )
      .bind(result.device_id)
      .first<{
        user_id: string;
        name: string;
        platform: string;
        token_hash: string;
        protocol_version: number;
        revoked_at: string | null;
      }>();
    expect(device).toMatchObject({
      user_id: userId,
      name: "my laptop",
      platform: "linux-x64",
      protocol_version: 1,
      revoked_at: null,
    });
    expect(device?.token_hash).toBe(await sha256Hex(result.credential));
    expect(device?.token_hash).not.toBe(result.credential);

    expect(
      await env.DB.prepare("SELECT COUNT(*) AS count FROM pairing_codes").first<{ count: number }>()
    ).toEqual({ count: 0 });

    // The console API lists the new device and the session exposes the MCP URL.
    const devicesResponse = await request(jar, "/api/devices");
    expect(devicesResponse.status).toBe(200);
    const devicesBody = (await devicesResponse.json()) as {
      devices: Array<{ name: string; online: boolean }>;
    };
    expect(devicesBody.devices.map((device) => device.name)).toContain("my laptop");
    const sessionResponse = await request(jar, "/api/session");
    const sessionBody = (await sessionResponse.json()) as { mcpUrl: string };
    expect(sessionBody.mcpUrl).toBe(`${BASE}/mcp`);

    // CLI logout revokes the credential and is idempotent.
    const revoke = await SELF.fetch(`${BASE}/device/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${result.credential}` },
    });
    expect(revoke.status).toBe(204);
    const revoked = await env.DB.prepare("SELECT revoked_at FROM devices WHERE id = ?")
      .bind(result.device_id)
      .first<{ revoked_at: string | null }>();
    expect(revoked?.revoked_at).not.toBeNull();

    const devicesAfter = (await (await request(jar, "/api/devices")).json()) as {
      devices: Array<{ name: string }>;
    };
    expect(devicesAfter.devices.map((device) => device.name)).not.toContain("my laptop");
  });

  it("requires sign-in for device verification and exposes providers", async () => {
    const pairing = await startPairing();
    const jar: Jar = new Map();
    const response = await request(
      jar,
      `/api/device?code=${encodeURIComponent(pairing.code)}&binding=${encodeURIComponent(pairing.binding)}`
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "sign_in_required" });

    const session = await request(jar, "/api/session");
    expect(session.status).toBe(200);
    const body = (await session.json()) as { user: null; providers: string[] };
    expect(body.user).toBeNull();
    expect(body.providers).toContain("github");
  });

  it("rejects a mismatched binding and a denied pairing", async () => {
    const { token } = await createUserAndSession();
    const jar: Jar = new Map([["shellbri_session", token]]);
    const pairing = await startPairing();

    const wrong = await request(
      jar,
      `/api/device?code=${encodeURIComponent(pairing.code)}&binding=wrong`
    );
    expect(wrong.status).toBe(400);
    expect(await wrong.json()).toMatchObject({ error: "invalid_code" });

    const denied = await decide(jar, pairing.code, pairing.binding, "deny");
    expect(denied.status).toBe(200);
    expect(await denied.json()).toEqual({ ok: true, decision: "deny" });

    const poll = await pollPairing(pairing.device_code, pairing.verifier);
    expect(poll.status).toBe(400);
    expect(await poll.json()).toMatchObject({ error: "access_denied" });
  });

  it("requires the PKCE verifier and enforces expiry", async () => {
    const { token } = await createUserAndSession();
    const jar: Jar = new Map([["shellbri_session", token]]);
    const pairing = await startPairing();
    await decide(jar, pairing.code, pairing.binding, "approve");

    const wrongVerifier = await pollPairing(pairing.device_code, randomToken(32));
    expect(wrongVerifier.status).toBe(400);
    expect(await wrongVerifier.json()).toMatchObject({ error: "invalid_grant" });

    // The pairing was not claimed by the failed attempt, so the right verifier still works.
    const ok = await pollPairing(pairing.device_code, pairing.verifier);
    expect(ok.status).toBe(200);

    const expired = await startPairing("old laptop");
    await env.DB.prepare("UPDATE pairing_codes SET expires_at = ? WHERE code_hash = ?")
      .bind(new Date(Date.now() - 1000).toISOString(), await sha256Hex(expired.code.replace("-", "")))
      .run();
    const expiredPoll = await pollPairing(expired.device_code, expired.verifier);
    expect(expiredPoll.status).toBe(400);
    expect(await expiredPoll.json()).toMatchObject({ error: "expired_token" });
  });

  it("revokes devices from the console and logs out", async () => {
    const { token } = await createUserAndSession();
    const jar: Jar = new Map([["shellbri_session", token]]);
    const pairing = await startPairing("desktop");
    await decide(jar, pairing.code, pairing.binding, "approve");
    const poll = await pollPairing(pairing.device_code, pairing.verifier);
    const { device_id: deviceId } = (await poll.json()) as { device_id: string };

    const remove = await request(jar, `/api/devices/${deviceId}/revoke`, {
      method: "POST",
      headers: { Origin: BASE },
    });
    expect(remove.status).toBe(200);
    expect(await remove.json()).toEqual({ ok: true, revoked: true });
    const revoked = await env.DB.prepare("SELECT revoked_at FROM devices WHERE id = ?")
      .bind(deviceId)
      .first<{ revoked_at: string | null }>();
    expect(revoked?.revoked_at).not.toBeNull();

    const second = await startPairing("laptop");
    await decide(jar, second.code, second.binding, "approve");
    const secondPoll = await pollPairing(second.device_code, second.verifier);
    expect(secondPoll.status).toBe(200);

    const revokeAll = await request(jar, "/api/devices/revoke-all", {
      method: "POST",
      headers: { Origin: BASE },
    });
    expect(revokeAll.status).toBe(200);
    const active = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM devices WHERE revoked_at IS NULL"
    ).first<{ count: number }>();
    expect(active).toEqual({ count: 0 });

    const logout = await request(jar, "/api/logout", {
      method: "POST",
      headers: { Origin: BASE },
    });
    expect(logout.status).toBe(200);
    expect(jar.has("shellbri_session")).toBe(false);
    expect(await env.DB.prepare("SELECT COUNT(*) AS count FROM console_sessions").first<{ count: number }>())
      .toEqual({ count: 0 });
  });

  it("rejects form posts without a matching Origin", async () => {
    const { token } = await createUserAndSession();
    const jar: Jar = new Map([["shellbri_session", token]]);
    const pairing = await startPairing();
    const body = JSON.stringify({ code: pairing.code, binding: pairing.binding, decision: "approve" });
    const response = await request(jar, "/api/device", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    expect(response.status).toBe(403);

    const nullOrigin = await request(jar, "/api/device", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "null" },
      body,
    });
    expect(nullOrigin.status).toBe(403);

    const poll = await pollPairing(pairing.device_code, pairing.verifier);
    expect(await poll.json()).toMatchObject({ status: "pending" });
  });

  it("signs into the console with GitHub and returns to the next URL", async () => {
    const jar: Jar = new Map();
    const next = "/device?code=ABCD-EFGH&binding=test-binding";
    const start = await request(jar, `/login/github?next=${encodeURIComponent(next)}`);
    expect(start.status).toBe(302);
    const github = new URL(start.headers.get("Location")!);
    expect(`${github.origin}${github.pathname}`).toBe("https://github.com/login/oauth/authorize");
    expect(github.searchParams.get("redirect_uri")).toBe(`${BASE}/auth/github/callback`);
    const state = github.searchParams.get("state")!;
    const challenge = github.searchParams.get("code_challenge")!;
    expect(jar.get("shellbri_login_state")).toBe(state);

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url === "https://github.com/login/oauth/access_token") {
          const body = new URLSearchParams(String(init?.body));
          expect(await sha256Base64Url(body.get("code_verifier")!)).toBe(challenge);
          expect(body.get("code")).toBe("gh-code");
          return Response.json({ access_token: "gh-access-token" });
        }
        if (url === "https://api.github.com/user") {
          return Response.json({ id: 4242, login: "consoleuser", email: null });
        }
        if (url === "https://api.github.com/user/emails") {
          return Response.json([
            { email: "console@example.com", primary: true, verified: true },
          ]);
        }
        throw new Error(`Unexpected outbound fetch: ${url}`);
      })
    );

    const callback = await request(
      jar,
      `/auth/github/callback?code=gh-code&state=${encodeURIComponent(state)}`
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get("Location")).toBe(next);
    expect(jar.has("shellbri_login_state")).toBe(false);
    expect(jar.has("shellbri_session")).toBe(true);

    const user = await env.DB.prepare(
      "SELECT github_id, login, email FROM users"
    ).first<{ github_id: string; login: string; email: string }>();
    expect(user).toEqual({
      github_id: "4242",
      login: "consoleuser",
      email: "console@example.com",
    });

    const sessionResponse = await request(jar, "/api/session");
    expect(sessionResponse.status).toBe(200);
    const sessionBody = (await sessionResponse.json()) as { user: { login: string } | null };
    expect(sessionBody.user?.login).toBe("consoleuser");
    const devicesResponse = await request(jar, "/api/devices");
    expect(devicesResponse.status).toBe(200);
  });

  it("prunes expired pairing rows and rate-limits /device/start per IP", async () => {
    const stale = await startPairing("stale-box");
    await env.DB.prepare("UPDATE pairing_codes SET expires_at = ? WHERE code_hash = ?")
      .bind(new Date(Date.now() - 5000).toISOString(), await sha256Hex(stale.code.replace("-", "")))
      .run();

    // Starting a new pairing prunes the expired row.
    await startPairing("fresh-box");
    const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM pairing_codes").first<{
      count: number;
    }>();
    expect(count).toEqual({ count: 1 });

    // Exceeding the per-IP rate limit (10 per 60s) returns 429.
    const challenge = await sha256Base64Url(randomToken(32));
    const ip = "203.0.113.42";
    for (let i = 0; i < 10; i++) {
      const res = await SELF.fetch(`${BASE}/device/start`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
        body: JSON.stringify({
          client_id: "shellbri-cli",
          name: `box-${i}`,
          platform: "linux-x64",
          protocolVersion: 1,
          code_challenge: challenge,
        }),
      });
      expect(res.status).toBe(200);
    }
    const blocked = await SELF.fetch(`${BASE}/device/start`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
      body: JSON.stringify({
        client_id: "shellbri-cli",
        name: "box-over-limit",
        platform: "linux-x64",
        protocolVersion: 1,
        code_challenge: challenge,
      }),
    });
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ error: "too_many_requests" });
  });
});
