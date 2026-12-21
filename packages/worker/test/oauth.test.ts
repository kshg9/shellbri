import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const BASE = "http://localhost:8787";

describe("OAuth gate", () => {
  it("rejects an unauthenticated MCP request with a discovery challenge", async () => {
    const response = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });

    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate");
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain("resource_metadata=");
    expect(challenge).toContain("/.well-known/oauth-protected-resource");
  });

  it("rejects an unknown bearer token", async () => {
    const response = await SELF.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer not-a-real-token",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });

    expect(response.status).toBe(401);
  });

  it("publishes protected resource metadata", async () => {
    const response = await SELF.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      resource: string;
      authorization_servers: string[];
      bearer_methods_supported: string[];
    };
    expect(body.resource).toBe(`${BASE}/mcp`);
    expect(body.authorization_servers).toEqual([BASE]);
    expect(body.bearer_methods_supported).toContain("header");
  });

  it("publishes authorization server metadata", async () => {
    const response = await SELF.fetch(`${BASE}/.well-known/oauth-authorization-server`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
    };
    expect(body.issuer).toBe(BASE);
    expect(body.authorization_endpoint).toBe(`${BASE}/authorize`);
    expect(body.token_endpoint).toBe(`${BASE}/oauth/token`);
    expect(body.registration_endpoint).toBe(`${BASE}/oauth/register`);
  });

  it("refuses to serve an origin other than MCP_RESOURCE", async () => {
    const response = await SELF.fetch("http://example.com/mcp");
    expect(response.status).toBe(500);
    expect(await response.text()).toContain("MCP_RESOURCE");
  });

  it("serves a plain placeholder on the root path", async () => {
    const response = await SELF.fetch(`${BASE}/`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("shellbri");
  });
});
