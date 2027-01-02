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
  finishWorkInputSchema,
  getConfigInputSchema,
  getMoreResultsInputSchema,
  grepFilesInputSchema,
  historyInputSchema,
  listDirectoryInputSchema,
  listSessionsInputSchema,
  parsePortalSessionId,
  readInputSchema,
  readProcessInputSchema,
  sendInputInputSchema,
  startProcessInputSchema,
  startWorkInputSchema,
  stopProcessInputSchema,
  stopSearchInputSchema,
  textToolResult,
  writeInputSchema,
  type DeviceToolResult,
} from "@shellbri/protocol";
import { z } from "zod";
import { handleDefaultRequest, handleProtectedResourceWellKnown, MCP_SCOPES } from "./router";
import { callDeviceTool, getDeviceStatus, sessionDoKey } from "./device-runtime";
import { listDevices, listPortalsForUser, type Device, type Portal } from "./devices";
import { userExists, type User } from "./users";

// cloudflare:workers types the env as Cloudflare.Env; at runtime it is our Env
// (including the OAUTH_PROVIDER helper injected by the OAuth layer).
const runtimeEnv = env as unknown as Env;

interface ResolvedTarget {
  /** Durable Object key: `<deviceId>:<portalId>` for portals, `<deviceId>` for legacy daemons. */
  doKey: string;
  deviceId: string;
  deviceName: string;
  platform: string;
  portalId: string | null;
  /** Portal name (or device name for legacy daemons). */
  name: string;
  workspaceRoot: string | null;
  online: boolean;
  lastSeenAt: string | null;
}

type ResolveResult = { ok: true; target: ResolvedTarget } | { ok: false; message: string };

function formatTargetLabel(target: ResolvedTarget): string {
  if (target.portalId !== null) {
    const folder = target.workspaceRoot ? ` (${target.workspaceRoot})` : "";
    return `${target.name} [${target.portalId}]${folder} on ${target.deviceName}`;
  }
  return `${target.deviceName} (${target.deviceId})`;
}

/** Loads all devices, portals, and live DO statuses for a user. */
async function loadUserTargets(
  env: Env,
  userId: string
): Promise<{
  devices: Device[];
  targets: ResolvedTarget[];
  byDevice: Map<string, ResolvedTarget[]>;
}> {
  const [devices, allPortals] = await Promise.all([
    listDevices(env.DB, userId),
    listPortalsForUser(env.DB, userId),
  ]);
  const portalsByDevice = new Map<string, Portal[]>();
  for (const portal of allPortals) {
    const list = portalsByDevice.get(portal.deviceId);
    if (list) list.push(portal);
    else portalsByDevice.set(portal.deviceId, [portal]);
  }

  const targets: ResolvedTarget[] = [];
  const byDevice = new Map<string, ResolvedTarget[]>();

  await Promise.all(
    devices.map(async (device) => {
      const devicePortals = portalsByDevice.get(device.id) ?? [];
      const [legacyStatus, portalTargets] = await Promise.all([
        getDeviceStatus(env, device.id),
        Promise.all(
          devicePortals.map(async (portal): Promise<ResolvedTarget> => {
            const status = await getDeviceStatus(env, device.id, portal.portalId);
            return {
              doKey: sessionDoKey(device.id, portal.portalId),
              deviceId: device.id,
              deviceName: device.name,
              platform: device.platform,
              portalId: portal.portalId,
              name: portal.name,
              workspaceRoot: status.device?.workspaceRoots?.[0] || portal.workspaceRoot || null,
              online: status.online,
              lastSeenAt: status.lastSeenAt ?? portal.lastSeenAt,
            };
          })
        ),
      ]);

      const deviceEntries: ResolvedTarget[] = [...portalTargets];
      if (legacyStatus.online || portalTargets.length === 0) {
        deviceEntries.push({
          doKey: device.id,
          deviceId: device.id,
          deviceName: device.name,
          platform: device.platform,
          portalId: null,
          name: device.name,
          workspaceRoot: legacyStatus.device?.workspaceRoots?.[0] ?? null,
          online: legacyStatus.online,
          lastSeenAt: legacyStatus.lastSeenAt ?? device.lastSeenAt,
        });
      }
      byDevice.set(device.id, deviceEntries);
      targets.push(...deviceEntries);
    })
  );

  return { devices, targets, byDevice };
}

/**
 * Resolves the portal or device a tool targets, then forwards the call.
 * Follow-up tools pass `sessionId` so calls route back to the portal that
 * started the session.
 */
async function withDevice(
  user: User | undefined,
  requested: string | undefined,
  run: (target: ResolvedTarget, signal?: AbortSignal) => Promise<DeviceToolResult>,
  signal?: AbortSignal,
  sessionId?: string
): Promise<DeviceToolResult> {
  if (signal?.aborted) {
    return textToolResult("Cancelled: request aborted.", true);
  }
  if (!user) {
    return textToolResult("Sign in is required to use device tools.", true);
  }
  const resolved = await resolveOnlineTarget(runtimeEnv, user.id, requested, sessionId);
  if (!resolved.ok) return textToolResult(resolved.message, true);
  if (signal?.aborted) {
    return textToolResult("Cancelled: request aborted.", true);
  }
  try {
    return await run(resolved.target, signal);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return textToolResult(
      `Tool failed on ${formatTargetLabel(resolved.target)}: ${message}`,
      true
    );
  }
}

/**
 * Picks the portal or device a tool call should run on.
 * - Follow-up calls carrying a portal-scoped sessionId route to that portal.
 * - Explicit `device` matches portal id, `<deviceId>:<portalId>`, legacy device id,
 *   then portal/device name (case-insensitive). Ambiguous matches always error.
 * - Without `device`, exactly one online target is used; otherwise an error lists them.
 */
async function resolveOnlineTarget(
  env: Env,
  userId: string,
  requested?: string,
  sessionId?: string
): Promise<ResolveResult> {
  const { devices, targets } = await loadUserTargets(env, userId);

  const offlineMessage = (target: ResolvedTarget): string =>
    target.portalId !== null
      ? `Portal "${target.name}" [${target.portalId}] on "${target.deviceName}" is offline. ` +
        "Start the daemon in that folder with `shellbri connect`, then try again."
      : `Device "${target.deviceName}" (${target.deviceId}) is offline. Start the daemon on it with ` +
        "`shellbri daemon` (or `shellbri connect`), then try again.";

  const parsedSession = sessionId ? parsePortalSessionId(sessionId) : null;
  if (parsedSession) {
    const sessionTarget = targets.find(
      (t) => t.deviceId === parsedSession.deviceId && t.portalId === parsedSession.portalId
    );
    if (sessionTarget && !requested) {
      if (!sessionTarget.online) return { ok: false, message: offlineMessage(sessionTarget) };
      return { ok: true, target: sessionTarget };
    }
  }

  const pickFromMatches = (matches: ResolvedTarget[], label: string): ResolveResult => {
    if (matches.length === 1) {
      const only = matches[0]!;
      if (!only.online) return { ok: false, message: offlineMessage(only) };
      return { ok: true, target: only };
    }
    // If a sessionId disambiguates among multiple matches, use that portal.
    if (parsedSession) {
      const narrowed = matches.find(
        (t) => t.deviceId === parsedSession.deviceId && t.portalId === parsedSession.portalId
      );
      if (narrowed) {
        if (!narrowed.online) return { ok: false, message: offlineMessage(narrowed) };
        return { ok: true, target: narrowed };
      }
    }
    const onlineMatches = matches.filter((t) => t.online);
    const list = onlineMatches.length > 1 ? onlineMatches : matches;
    if (onlineMatches.length === 1 && matches.every((t) => t.portalId === null)) {
      return { ok: true, target: onlineMatches[0]! };
    }
    const allLegacy = matches.every((t) => t.portalId === null);
    const kind = allLegacy ? "devices" : "portals/devices";
    const qualifier = onlineMatches.length > 1 ? "online " : "";
    return {
      ok: false,
      message:
        `Multiple ${qualifier}${kind} are named "${label}". ` +
        `Pass a specific ${allLegacy ? "device" : "portal"} id: ${list.map(formatTargetLabel).join(", ")}.`,
    };
  };

  if (requested) {
    const trimmed = requested.trim();

    // 1. Exact DO key (`deviceId:portalId`), portal id, or device id.
    const byDoKey = targets.filter((t) => t.doKey === trimmed);
    if (byDoKey.length > 0) return pickFromMatches(byDoKey, requested);

    const byPortalId = targets.filter((t) => t.portalId === trimmed);
    if (byPortalId.length > 0) return pickFromMatches(byPortalId, requested);

    const byDeviceId = targets.filter((t) => t.deviceId === trimmed);
    if (byDeviceId.length > 0) return pickFromMatches(byDeviceId, requested);

    // 2. Name match (case-insensitive) against portal names and legacy device names.
    const needle = trimmed.toLowerCase();
    const byName = targets.filter((t) => t.name.toLowerCase() === needle);
    if (byName.length > 0) return pickFromMatches(byName, requested);

    // 3. Fallback: device name match (for devices that have portals).
    const byDeviceName = targets.filter((t) => t.deviceName.toLowerCase() === needle);
    if (byDeviceName.length > 0) return pickFromMatches(byDeviceName, requested);

    const available = targets.length
      ? ` Available: ${targets.map(formatTargetLabel).join(", ")}.`
      : devices.length
        ? ` Paired devices: ${devices.map((d) => `"${d.name}"`).join(", ")}.`
        : " No devices are paired with this account yet.";
    return { ok: false, message: `No device named "${requested}" (or matching portal) was found.${available}` };
  }

  const online = targets.filter((t) => t.online);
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
        `Multiple portals/devices are online: ${online.map(formatTargetLabel).join(", ")}. ` +
        "Pass the `device` argument with a portal name or id.",
    };
  }
  return { ok: true, target: online[0]! };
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
        "Pair a machine with the shellbri CLI first; when more than one portal or device is online, " +
        "pass its name or id as the device argument. Prefer read for text and code files; " +
        "use attach_file sparingly only when the user needs the file itself, such as an image. " +
        "Before working in a project, read its AGENTS.md if it has one. " +
        "Before changing files, call start_work with a short note, pass the returned lockId on " +
        "later calls, and call finish_work when done.",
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
    target: ResolvedTarget,
    tool: string,
    args: unknown,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<DeviceToolResult> =>
    callDeviceTool(runtimeEnv, target.doKey, tool, args, timeoutMs, {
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
        "List paired devices and their portals (project folders) with online status.",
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
      const { devices, byDevice } = await loadUserTargets(runtimeEnv, user.id);
      if (devices.length === 0) {
        return textToolResult(
          "No devices are paired with this account yet. Run `shellbri connect` on a machine to pair one."
        );
      }
      const lines: string[] = [];
      for (const device of devices) {
        const entries = byDevice.get(device.id) ?? [];
        const portals = entries.filter((e) => e.portalId !== null);
        const legacy = entries.find((e) => e.portalId === null);
        const anyOnline = entries.some((e) => e.online);
        const timestamps = [device.lastSeenAt, ...entries.map((e) => e.lastSeenAt)].filter(
          (v): v is string => v !== null
        );
        timestamps.sort();
        const lastSeen = timestamps.length > 0 ? timestamps[timestamps.length - 1]! : null;
        const deviceState = anyOnline
          ? "online"
          : lastSeen
            ? `offline (last seen ${lastSeen})`
            : "offline (never connected)";
        lines.push(`- ${device.name} [${device.id}] (${device.platform}) — ${deviceState}`);
        for (const portal of portals) {
          const portalState = portal.online
            ? "online"
            : portal.lastSeenAt
              ? `offline (last seen ${portal.lastSeenAt})`
              : "offline";
          const folder = portal.workspaceRoot ? ` (${portal.workspaceRoot})` : "";
          lines.push(`  - ${portal.name} [${portal.portalId}]${folder} — ${portalState}`);
        }
        if (legacy && portals.length > 0 && legacy.online) {
          const folder = legacy.workspaceRoot ? ` (${legacy.workspaceRoot})` : "";
          lines.push(`  - legacy daemon [${device.id}]${folder} — online`);
        }
      }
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
        ...(input.lockId !== undefined ? { lockId: input.lockId } : {}),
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
        ...(input.lockId !== undefined ? { lockId: input.lockId } : {}),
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
        ...(input.lockId !== undefined ? { lockId: input.lockId } : {}),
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
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal, input.sessionId)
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
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal, input.sessionId)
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
        ...(input.lockId !== undefined ? { lockId: input.lockId } : {}),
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
        ...(input.lockId !== undefined ? { lockId: input.lockId } : {}),
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal, input.sessionId)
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
        ...(input.lockId !== undefined ? { lockId: input.lockId } : {}),
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal, input.sessionId)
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
        ...(input.lockId !== undefined ? { lockId: input.lockId } : {}),
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal, input.sessionId)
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

  server.registerTool(
    "start_work",
    {
      title: "Start work",
      description:
        "Mark a project portal busy with a short note and return a lockId to pass on subsequent " +
        "write, edit, and command calls. Fails if the portal is already busy.",
      inputSchema: startWorkInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, "start_work", { note: input.note }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
  );

  server.registerTool(
    "finish_work",
    {
      title: "Finish work",
      description:
        "Clear the busy sign on a project portal using the lockId returned by start_work. " +
        "Setting force: true clears it without the lockId; use force only if the user explicitly asks.",
      inputSchema: finishWorkInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, "finish_work", {
        ...(input.lockId !== undefined ? { lockId: input.lockId } : {}),
        ...(input.force !== undefined ? { force: input.force } : {}),
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
  );

  server.registerTool(
    "history",
    {
      title: "Recent portal history",
      description:
        "Return the last 20 (max 100) tool calls recorded for this portal from audit.jsonl " +
        "(time, tool, redacted summary, status, duration) plus the current busy note, with no command output.",
      inputSchema: historyInputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input, ctx) => withDevice(user, input.device, async (target, signal) =>
      forward(target, "history", {
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      }, DEFAULT_EXEC_TIMEOUT_MS, signal), ctx.mcpReq.signal)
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
