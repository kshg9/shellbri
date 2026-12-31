import { SELF } from "cloudflare:test";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/index";

const BASE = "http://localhost:8787";

const SERVER_INFO = {
  name: "shellbri",
  title: "shellbri",
  version: "0.1.0",
  description: "Self-hosted remote MCP for running tools on your own machines.",
  websiteUrl: `${BASE}/`,
  icons: [
    {
      src: `${BASE}/icon.png`,
      mimeType: "image/png",
      sizes: ["256x256"],
    },
    {
      src: `${BASE}/icon.svg`,
      mimeType: "image/svg+xml",
      sizes: ["any"],
    },
  ],
};

const handler = createMcpHandler(createServer);

function parseMcpMessage(raw: string): Record<string, unknown> {
  const dataLine = raw.split("\n").find((line) => line.startsWith("data:"));
  const payload = dataLine ? dataLine.slice(5).trim() : raw;
  return JSON.parse(payload) as Record<string, unknown>;
}

async function mcpFetch(
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ response: Response; message: Record<string, unknown> }> {
  const response = await handler.fetch(
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(body),
    }),
    {},
  );
  return { response, message: parseMcpMessage(await response.text()) };
}

describe("MCP server discovery metadata", () => {
  it("publishes identity, icons, and instructions on legacy initialize", async () => {
    const { response, message } = await mcpFetch({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    });

    expect(response.status).toBe(200);
    expect(message.result).toMatchObject({
      protocolVersion: "2025-11-25",
      serverInfo: SERVER_INFO,
      instructions: expect.stringContaining("paired shellbri devices"),
    });
  });

  it("publishes server/discover and per-response serverInfo for 2026-07-28", async () => {
    const meta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const modernHeaders = {
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "server/discover",
    };

    const discover = await mcpFetch(
      {
        jsonrpc: "2.0",
        id: "discover",
        method: "server/discover",
        params: { _meta: meta },
      },
      modernHeaders,
    );
    expect(discover.response.status).toBe(200);
    expect(discover.message.result).toMatchObject({
      resultType: "complete",
      supportedVersions: expect.arrayContaining(["2026-07-28"]),
      capabilities: { tools: { listChanged: true } },
      instructions: expect.stringContaining("paired shellbri devices"),
      ttlMs: 60_000,
      cacheScope: "public",
      _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO },
    });

    const listed = await mcpFetch(
      {
        jsonrpc: "2.0",
        id: "tools",
        method: "tools/list",
        params: { _meta: meta },
      },
      { ...modernHeaders, "Mcp-Method": "tools/list" },
    );
    expect(listed.response.status).toBe(200);
    expect(listed.message.result).toMatchObject({
      ttlMs: 60_000,
      cacheScope: "public",
      _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO },
    });
  });

  it("serves same-origin SVG and PNG icons without authentication", async () => {
    const svg = await SELF.fetch(`${BASE}/icon.svg`);
    expect(svg.status).toBe(200);
    expect(svg.headers.get("content-type")).toContain("image/svg+xml");
    expect(await svg.text()).toContain("<svg");

    const png = await SELF.fetch(`${BASE}/icon.png`);
    expect(png.status).toBe(200);
    expect(png.headers.get("content-type")).toContain("image/png");
    const bytes = new Uint8Array(await png.arrayBuffer());
    expect(Array.from(bytes.slice(0, 8))).toEqual([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
  });
});
