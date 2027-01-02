import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "../src/index";

// These tests exercise the MCP server itself over an in-memory transport.
// They do not go through the HTTP OAuth layer; auth.test.ts covers that.

let close: (() => Promise<void>) | undefined;

async function connectClient(authInfo?: AuthInfo): Promise<Client> {
  const server = createServer(authInfo ? { authInfo } : {});
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  close = async () => {
    await client.close();
    await server.close();
  };
  return client;
}

afterEach(async () => {
  await close?.();
  close = undefined;
});

describe("MCP tools", () => {
  it("lists the available tools", async () => {
    const client = await connectClient();
    const result = await client.listTools();
    expect(result.tools.map((tool) => tool.name)).toEqual([
      "ping",
      "list_devices",
      "exec",
      "read",
      "attach_file",
      "write",
      "edit",
      "ls",
      "find",
      "grep",
      "get_more_results",
      "stop_search",
      "start_process",
      "read_process",
      "send_input",
      "stop_process",
      "list_sessions",
      "get_config",
      "start_work",
      "finish_work",
      "history",
    ]);
    expect(result.tools[0]?.annotations?.readOnlyHint).toBe(true);
    const exec = result.tools.find((tool) => tool.name === "exec");
    expect(exec?.annotations?.destructiveHint).toBe(true);
    expect(exec?.annotations?.openWorldHint).toBe(true);
    const read = result.tools.find((tool) => tool.name === "read");
    expect(read?.annotations?.readOnlyHint).toBe(true);
    const attach = result.tools.find((tool) => tool.name === "attach_file");
    expect(attach?.annotations?.readOnlyHint).toBe(true);
    expect(attach?.description).toContain("sparingly");
  });

  it("runs ping with and without a message", async () => {
    const client = await connectClient();

    const plain = await client.callTool({ name: "ping", arguments: {} });
    expect(plain.content).toEqual([{ type: "text", text: "pong" }]);

    const echoed = await client.callTool({ name: "ping", arguments: { message: "hello" } });
    expect(echoed.content).toEqual([{ type: "text", text: "pong: hello" }]);
  });

  it("reports the signed-in user from auth info", async () => {
    const client = await connectClient({
      token: "test-token",
      clientId: "test-client",
      scopes: [],
      extra: {
        user: {
          id: "user-1",
          login: "octocat",
          email: "octocat@example.com",
          provider: "github",
        },
      },
    });

    const result = await client.callTool({ name: "ping", arguments: {} });
    expect(result.content).toEqual([
      { type: "text", text: "pong (signed in as octocat via github)" },
    ]);
  });
});
