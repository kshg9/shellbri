import { env } from "cloudflare:workers";
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { McpServer, createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import {
  ATTACH_FILE_TOOL_NAME,
  DEFAULT_EXEC_TIMEOUT_MS,
  EXEC_TOOL_NAME,
  LIST_DEVICES_TOOL_NAME,
  attachFileInputSchema,
  editInputSchema,
  execInputSchema,
  findPathsInputSchema,
  getConfigInputSchema,
  getMoreResultsInputSchema,
  grepFilesInputSchema,
  listDirectoryInputSchema,
  listSessionsInputSchema,
  readInputSchema,
  readProcessInputSchema,
  sendInputInputSchema,
  startProcessInputSchema,
  stopProcessInputSchema,
  stopSearchInputSchema,
  textToolResult,
  writeInputSchema,
  type DeviceToolResult,
} from "@shellbri/protocol";
import { z } from "zod";
import { handleDefaultRequest, handleProtectedResourceWellKnown, MCP_SCOPES } from "./router";
import { callDeviceTool, getDeviceStatus } from "./device-runtime";
import { listDevices } from "./devices";
import { userExists, type User } from "./users";

// cloudflare:workers types the env as Cloudflare.Env; at runtime it is our Env
// (including the OAUTH_PROVIDER helper injected by the OAuth layer).
const runtimeEnv = env as unknown as Env;

interface ResolvedDevice {
  id: string;
  name: string;
  platform: string;
}

type ResolveResult = { ok: true; device: ResolvedDevice } | { ok: false; message: string };

/**
 * Resolves the device an fs tool targets, then forwards the call. Shared by
 * read/write/edit/ls/find/grep so each tool stays a thin wrapper.
 */
async function withDevice(
  user: User | undefined,
  requested: string | undefined,
  run: (target: { ok: true; device: ResolvedDevice }, signal?: AbortSignal) => Promise<DeviceToolResult>,
  signal?: AbortSignal
): Promise<DeviceToolResult> {
  if (signal?.aborted) {
    return textToolResult("Cancelled: request aborted.", true);
  }
  if (!user) {
    return textToolResult("Sign in is required to use device tools.", true);
  }
  const target = await resolveOnlineDevice(runtimeEnv, user.id, requested);
  if (!target.ok) return textToolResult(target.message, true);
  if (signal?.aborted) {
    return textToolResult("Cancelled: request aborted.", true);
  }
  try {
    return await run(target, signal);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return textToolResult(
      `Tool failed on ${target.device.name} (${target.device.id}): ${message}`,
      true
    );
  }
}

/**
 * Picks the device a tool call should run on. An explicit `device` argument is
 * matched by id first, then by name. Without one, exactly one online device is
 * used; otherwise the result tells the model what to do next.
 */
async function resolveOnlineDevice(
  env: Env,
  userId: string,
  requested?: string
): Promise<ResolveResult> {
  const devices = await listDevices(env.DB, userId);
  const entries = await Promise.all(
    devices.map(async (device) => ({ device, status: await getDeviceStatus(env, device.id) }))
  );
  const onlineIds = new Set(entries.filter((e) => e.status.online).map((e) => e.device.id));

  const offlineMessage = (device: { id: string; name: string }): string =>
    `Device "${device.name}" (${device.id}) is offline. Start the daemon on it with ` +
    "`shellbri daemon` (or `shellbri connect`), then try again.";

  if (requested) {
    const byId = devices.find((device) => device.id === requested);
    if (byId) {
      if (!onlineIds.has(byId.id)) return { ok: false, message: offlineMessage(byId) };
      return { ok: true, device: byId };
    }

    const needle = requested.trim().toLowerCase();
    const matches = devices.filter((device) => device.name.toLowerCase() === needle);
    if (matches.length === 0) {
      const names = devices.length
        ? ` Paired devices: ${devices.map((d) => `"${d.name}"`).join(", ")}.`
        : " No devices are paired with this account yet.";
      return { ok: false, message: `No device named "${requested}" was found.${names}` };
    }
    if (matches.length > 1) {
      const onlineMatches = matches.filter((device) => onlineIds.has(device.id));
      if (onlineMatches.length === 1) return { ok: true, device: onlineMatches[0]! };
      const list = onlineMatches.length > 1 ? onlineMatches : matches;
      return {
        ok: false,
        message:
          `Multiple ${onlineMatches.length > 1 ? "online " : ""}devices are named "${requested}". Pass a device id instead: ` +
          list.map((d) => `${d.name} (${d.id})`).join(", ") + ".",
      };
    }
    const device = matches[0]!;
    if (!onlineIds.has(device.id)) return { ok: false, message: offlineMessage(device) };
    return { ok: true, device };
  }

  const online = entries.filter((e) => e.status.online).map((e) => e.device);
  if (online.length === 0) {
    return {
      ok: false,
      message:
        "No devices are online. Run `shellbri connect` (or `shellbri daemon` if already " +
        "paired) on the machine you want to use, then try again.",
    };
  }
  if (online.length > 1) {
    return {
      ok: false,
      message:
        `Multiple devices are online: ${online.map((d) => `${d.name} (${d.id})`).join(", ")}. ` +
        "Pass the `device` argument with a device name or id.",
    };
  }
  return { ok: true, device: online[0]! };
}

/**
 * Builds one MCP server instance. The SDK calls this factory for each
 * request with the auth info the OAuth layer passed in, so nothing is shared
 * between requests here.
 */
export function createServer({
  authInfo,
  waitUntil,
}: {
  authInfo?: AuthInfo;
  waitUntil?: (promise: Promise<unknown>) => void;
} = {}): McpServer {
  // Icons live next to the web console on the Worker's origin. Clients fetch
  // them without credentials, and the spec expects icon URLs to be same-origin.
  const serverOrigin = new URL(runtimeEnv.MCP_RESOURCE).origin;
  const server = new McpServer(
    {
      name: "shellbri",
      title: "shellbri",
      version: "0.1.0",
      description: "Self-hosted remote MCP for running tools on your own machines.",
      websiteUrl: `${serverOrigin}/`,
      icons: [
        {
          src: `${serverOrigin}/icon.png`,
          mimeType: "image/png",
          sizes: ["256x256"],
        },
        {
          src: `${serverOrigin}/icon.svg`,
          mimeType: "image/svg+xml",
          sizes: ["any"],
        },
      ],
    },
    {
      instructions:
        "Use these tools to run commands and work with files on paired shellbri devices. " +
        "Pair a machine with the shellbri CLI first; when more than one device is online, " +
        "pass its name or id as the device argument. Prefer read for text and code files; " +
        "use attach_file sparingly only when the user needs the file itself, such as an image. " +
        "Before working in a project, read its AGENTS.md if it has one.",
      // Static metadata is identical for all signed-in users; let web-chat clients
      // cache it and keep prompt caches warm.
      cacheHints: {
        "server/discover": { ttlMs: 60_000, cacheScope: "public" },
        "tools/list": { ttlMs: 60_000, cacheScope: "public" },
      },
    }
  );
  const user = authInfo?.extra?.user as User | undefined;
  const keepAlive =
    waitUntil ??
    ((authInfo?.extra as { waitUntil?: (promise: Promise<unknown>) => void } | undefined)
      ?.waitUntil);
  const forward = (
    target: { ok: true; device: ResolvedDevice },
    tool: string,
    args: unknown,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<DeviceToolResult> =>
    callDeviceTool(runtimeEnv, target.device.id, tool, args, timeoutMs, {
      signal,
      waitUntil: keepAlive,
    });

  server.registerTool(
    "ping",
    {
      title: "Ping",
      description:
        "Check that the shellbri MCP endpoint is reachable. Optionally echoes a message back.",
      inputSchema: z.object({
        message: z.string().optional().describe("Text to echo back in the reply."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ message }) => {
      const text =
        message !== undefined
          ? `pong: ${message}`
          : user
            ? `pong (signed in as ${user.login} via ${user.provider})`
            : "pong";
      return {
        content: [{ type: "text", text }],
      };
    }
  );

  server.registerTool(
    LIST_DEVICES_TOOL_NAME,
    {
      title: "List devices",
      description:
        "List devices paired with the signed-in shellbri account and whether each one is online.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (!user) {
        return textToolResult("Sign in is required to list devices.", true);
      }
      const devices = await listDevices(runtimeEnv.DB, user.id);
      const entries = await Promise.all(
        devices.map(async (device) => ({
          device,
          status: await getDeviceStatus(runtimeEnv, device.id),
        }))
      );
      if (entries.length === 0) {
        return textToolResult(
          "No devices are paired with this account yet. Run `shellbri connect` on a machine to pair one."
        );
      }
      const lines = entries.map(({ device, status }) => {
        const lastSeen = status.lastSeenAt ?? device.lastSeenAt;
        const state = status.online
          ? "online"
          : lastSeen
            ? `offline (last seen ${lastSeen})`
            : "offline (never connected)";
        return `- ${device.name} [${device.id}] (${device.platform}) — ${state}`;
      });
      return textToolResult(`Devices:\n${lines.join("\n")}`);
    }
  );

  server.registerTool(
    EXEC_TOOL_NAME,
    {
      title: "Run shell command",
      description:
        `Run a shell command on one of your paired devices. The command runs with the permissions ` +
        `of the daemon user on that machine, not in a sandbox. Output is bounded and truncated ` +
        `with a note. If the command is still running after yieldTimeMs, a sessionId is returned ` +
        `for read_process/send_input/stop_process. Use the \`device\` argument when more than one ` +
        `device is online; without it the call runs on the single online device. Working directory ` +
        `defaults to the device workspace root and cannot escape it.`,
      inputSchema: execInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) => {
      const timeoutMs = input.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
      return forward(target, EXEC_TOOL_NAME, {
        command: input.command,
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        timeoutMs,
        ...(input.yieldTimeMs !== undefined ? { yieldTimeMs: input.yieldTimeMs } : {}),
      }, timeoutMs, signal);
    }, ctx.mcpReq.signal)
  );

  // Shared device tools: run a command or touch files on a paired machine.
  server.registerTool(
    "read",
    {
      title: "Read file",
      description:
        "Read a text file on a paired device as line-numbered output. Paths are relative " +
        "to the device workspace root and cannot escape it. Binary files are not supported. " +
        "To read several files, pass them together in files instead of calling once per file.",
      inputSchema: readInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, "read", {
        ...(input.path !== undefined ? { path: input.path } : {}),
        ...(input.files !== undefined ? { files: input.files } : {}),
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
  );

  server.registerTool(
    ATTACH_FILE_TOOL_NAME,
    {
      title: "Attach file",
      description:
        "Retrieve one file from a paired device as MCP content when the user specifically asks for " +
        "the file itself (for example an image, PDF, audio clip, or binary). Use this sparingly; " +
        "prefer `read` for text and code files. Small text is returned as text, images and audio as " +
        "native content blocks, and PDFs/other binaries as embedded resources. The file must be " +
        "inside a workspace root, is subject to local policy, and is capped at 5 MiB (text at 64 KiB).",
      inputSchema: attachFileInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, ATTACH_FILE_TOOL_NAME, {
        path: input.path,
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
  );

  server.registerTool(
    "write",
    {
      title: "Write file",
      description:
        "Create, overwrite, or append to a file on a paired device inside its workspace. Creates " +
        "parent directories; overwrites are atomic and preserve the existing file mode.",
      inputSchema: writeInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, "write", {
        path: input.path,
        content: input.content,
        ...(input.append !== undefined ? { append: input.append } : {}),
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
  );

  server.registerTool(
    "edit",
    {
      title: "Edit file",
      description:
        "Apply one or more exact oldText/newText replacements in a file on a paired device. Each " +
        "edit must match a unique, non-overlapping region of the original file. Returns a unified " +
        "diff and the first changed line; fails loudly on stale or ambiguous matches.",
      inputSchema: editInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, "edit", {
        path: input.path,
        edits: input.edits,
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
  );

  server.registerTool(
    "ls",
    {
      title: "List directory",
      description:
        "List a directory on a paired device, non-recursive, sorted, dotfiles first.",
      inputSchema: listDirectoryInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, "ls", { path: input.path }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
  );

  server.registerTool(
    "find",
    {
      title: "Find paths",
      description:
        "Find files under a workspace directory on a paired device by glob pattern or name " +
        "substring using fd (respects .gitignore). Returns a bounded first page plus a sessionId; " +
        "use get_more_results to page and stop_search to cancel.",
      inputSchema: findPathsInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, "find", {
        pattern: input.pattern,
        ...(input.searchRoot !== undefined ? { searchRoot: input.searchRoot } : {}),
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
  );

  server.registerTool(
    "grep",
    {
      title: "Search files",
      description:
        "Search files under a workspace directory on a paired device for a regular expression " +
        "(or literal) pattern using ripgrep (respects .gitignore), with optional context lines. " +
        "Returns a bounded first page plus a sessionId; use get_more_results to page and " +
        "stop_search to cancel.",
      inputSchema: grepFilesInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, "grep", {
        pattern: input.pattern,
        ...(input.path !== undefined ? { path: input.path } : {}),
        ...(input.glob !== undefined ? { glob: input.glob } : {}),
        ...(input.ignoreCase !== undefined ? { ignoreCase: input.ignoreCase } : {}),
        ...(input.context !== undefined ? { context: input.context } : {}),
        ...(input.literal !== undefined ? { literal: input.literal } : {}),
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
  );

  server.registerTool(
    "get_more_results",
    {
      title: "Get more search results",
      description:
        "Fetch the next page of results from a find or grep search session started on a paired device.",
      inputSchema: getMoreResultsInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, "get_more_results", {
        sessionId: input.sessionId,
        ...(input.length !== undefined ? { length: input.length } : {}),
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
  );

  server.registerTool(
    "stop_search",
    {
      title: "Stop search",
      description: "Cancel a find or grep search session on a paired device and discard its remaining results.",
      inputSchema: stopSearchInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, "stop_search", {
        sessionId: input.sessionId,
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
  );

  server.registerTool(
    "start_process",
    {
      title: "Start process",
      description:
        "Start a long-running shell command on a paired device and return a sessionId immediately. " +
        "Use read_process to read output, send_input to write stdin, stop_process to stop it, and " +
        "list_sessions to see active sessions. Output is spooled to a file on the device.",
      inputSchema: startProcessInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, "start_process", {
        command: input.command,
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
  );

  server.registerTool(
    "read_process",
    {
      title: "Read process output",
      description:
        "Read output from a process session starting at an opaque cursor. Optionally wait for new " +
        "output or process exit. Returns the next cursor and whether more output is available.",
      inputSchema: readProcessInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, "read_process", {
        sessionId: input.sessionId,
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        ...(input.waitMs !== undefined ? { waitMs: input.waitMs } : {}),
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
  );

  server.registerTool(
    "send_input",
    {
      title: "Send process input",
      description:
        "Write text to the stdin of a running process session (for REPLs and interactive tools). " +
        "Appends a newline by default.",
      inputSchema: sendInputInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, "send_input", {
        sessionId: input.sessionId,
        input: input.input,
        ...(input.newline !== undefined ? { newline: input.newline } : {}),
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
  );

  server.registerTool(
    "stop_process",
    {
      title: "Stop process",
      description:
        "Stop a process session with a signal (default SIGTERM), escalating to SIGKILL after a grace period.",
      inputSchema: stopProcessInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, "stop_process", {
        sessionId: input.sessionId,
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
  );

  server.registerTool(
    "list_sessions",
    {
      title: "List process sessions",
      description: "List active and recently exited process sessions on a paired device.",
      inputSchema: listSessionsInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, "list_sessions", {}, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
  );

  server.registerTool(
    "get_config",
    {
      title: "Get device config",
      description:
        "Return non-secret daemon policy for a paired device: workspace roots, blocked paths, " +
        "blocked command patterns, and a note that exec is not sandboxed.",
      inputSchema: getConfigInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, "get_config", {}, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
  );

  return server;
}

// One stateless Streamable HTTP handler. It speaks MCP and trusts whatever
// authInfo the OAuth layer hands it; it does not check bearer tokens itself.
const mcpHandler = createMcpHandler(createServer);

// Durable Object class exported alongside the Worker entrypoint so Wrangler can
// route /device/ws upgrades to the right object per device.
export { DeviceSession } from "./device-session";

/** The verified token facts that workers-oauth-provider puts on ctx.auth. */
interface ResourceAuth {
  token: string;
  audience: string;
  scope: string[];
  expiresAt?: number;
  clientId: string;
}

/**
 * OAuth 2.1 authorization server and protected-resource gate in one object.
 *
 * - /mcp is the protected API route. Without a valid bearer token the provider
 *   answers 401 with a WWW-Authenticate header pointing at the resource
 *   metadata, which is how MCP clients discover the login flow.
 * - /oauth/register, /oauth/token, and /.well-known/* are implemented by the
 *   provider.
 * - Everything else (/, /authorize, /auth/<provider>/callback) falls through to
 *   defaultHandler below.
 */
const oauthProvider = new OAuthProvider<Env>({
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",

  // Log failed client handshakes/DCR/token exchanges; the provider still
  // answers with its own RFC-compliant error response.
  onError({ status, code, internal, request }) {
    console.warn({ status, code, internal, url: request?.url });
  },

  // Advertised in the authorization-server discovery document so stricter
  // clients know the consent scope in advance.
  scopesSupported: MCP_SCOPES,

  apiRoute: "/mcp",
  apiHandler: {
    async fetch(request, env, ctx) {
      const auth = (ctx as ExecutionContext<User> & { auth?: ResourceAuth }).auth;
      const props = (ctx as ExecutionContext<User>).props;

      if (props && typeof props.id === "string") {
        const active = await userExists(env.DB, props.id);
        if (!active) {
          return new Response(
            JSON.stringify({
              error: "invalid_token",
              error_description: "Account access has been revoked.",
            }),
            {
              status: 401,
              headers: {
                "Content-Type": "application/json",
                "Cache-Control": "no-store",
              },
            }
          );
        }
      }

      // Pass the verified token and the decrypted grant props into the SDK as
      // AuthInfo. The server factory above reads extra.user in the ping tool.
      const authInfo: AuthInfo | undefined = auth
        ? {
            token: auth.token,
            clientId: auth.clientId,
            scopes: auth.scope,
            ...(auth.expiresAt !== undefined ? { expiresAt: auth.expiresAt } : {}),
            resource: new URL(auth.audience),
            extra: {
              ...(props ? { user: props } : {}),
              waitUntil: (promise: Promise<unknown>) => ctx.waitUntil(promise),
            },
          }
        : undefined;

      return mcpHandler.fetch(request, authInfo ? { authInfo } : {});
    },
  },

  defaultHandler: {
    fetch(request, env) {
      return handleDefaultRequest(request, env);
    },
  },

  // Every issued token is bound to this exact URL.
  resourceMetadata: {
    resource: runtimeEnv.MCP_RESOURCE,
    resource_name: "shellbri",
  },
  // Baseline scopes the MCP resource requires; the provider resolves this into
  // the protected resource metadata's scopes_supported and the 401 scope challenge.
  requiredScopes: MCP_SCOPES,

  // Let MCP clients identify themselves with a Client ID Metadata Document
  // (an https URL client_id) instead of asking the user for a client secret.
  clientIdMetadataDocumentEnabled: true,
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // A token minted for one origin must never be accepted on another. This
    // also turns a stale MCP_RESOURCE into a clear error instead of confusing
    // 401s from every client.
    const requestOrigin = new URL(request.url).origin;
    const resourceOrigin = new URL(env.MCP_RESOURCE).origin;
    if (requestOrigin !== resourceOrigin) {
      return Promise.resolve(
        new Response(
          `MCP_RESOURCE is ${env.MCP_RESOURCE}, but this Worker is served from ${requestOrigin}. ` +
            `Set MCP_RESOURCE in wrangler.jsonc to ${requestOrigin}/mcp and restart or deploy again.\n`,
          { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } }
        )
      );
    }
    // The OAuth provider only answers the canonical protected-resource metadata
    // path; serve the bare RFC 9728 prefix here for clients that probe it.
    if (new URL(request.url).pathname === "/.well-known/oauth-protected-resource") {
      return Promise.resolve(handleProtectedResourceWellKnown(request, env, "shellbri"));
    }
    return oauthProvider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
