import { z } from "zod";

export const PROTOCOL_VERSION = 1;
export const CLI_CLIENT_ID = "shellbri-cli";
export const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
export const MAX_EXEC_TIMEOUT_MS = 120_000;
export const EXEC_TOOL_NAME = "exec";
export const LIST_DEVICES_TOOL_NAME = "list_devices";
export const ATTACH_FILE_TOOL_NAME = "attach_file";
export const PORTAL_ID_REGEX = /^[A-Za-z0-9-]{1,64}$/;
export const portalIdSchema = z.string().regex(PORTAL_ID_REGEX);
export const portalNameSchema = z.string().trim().min(1).max(100);

const PORTAL_SESSION_PREFIX = "p--";
const PORTAL_SESSION_SEP = "--";

/**
 * Encodes a portal's (deviceId, portalId) into a session id so stateless
 * follow-up calls (read_process, get_more_results, etc.) route back to the
 * portal that started the session. Uses `--` separators so the id stays within
 * `[A-Za-z0-9-]+`.
 */
export function formatPortalSessionId(
  deviceId: string,
  portalId: string,
  rawId: string
): string {
  return `${PORTAL_SESSION_PREFIX}${deviceId}${PORTAL_SESSION_SEP}${portalId}${PORTAL_SESSION_SEP}${rawId}`;
}

/** Extracts { deviceId, portalId } from a portal-scoped session id, or null. */
export function parsePortalSessionId(
  sessionId: string
): { deviceId: string; portalId: string } | null {
  if (!sessionId.startsWith(PORTAL_SESSION_PREFIX)) return null;
  const rest = sessionId.slice(PORTAL_SESSION_PREFIX.length);
  const firstSep = rest.indexOf(PORTAL_SESSION_SEP);
  if (firstSep <= 0) return null;
  const secondSep = rest.indexOf(PORTAL_SESSION_SEP, firstSep + PORTAL_SESSION_SEP.length);
  if (
    secondSep <= firstSep + PORTAL_SESSION_SEP.length ||
    secondSep >= rest.length - PORTAL_SESSION_SEP.length
  ) {
    return null;
  }
  const deviceId = rest.slice(0, firstSep);
  const portalId = rest.slice(firstSep + PORTAL_SESSION_SEP.length, secondSep);
  if (!PORTAL_ID_REGEX.test(portalId)) return null;
  return { deviceId, portalId };
}

// Application close codes (4000-4999) for device WebSocket connections.
export const CLOSE_REVOKED = 4001;
export const CLOSE_REPLACED = 4002;
export const CLOSE_PROTOCOL_ERROR = 4003;
export const CLOSE_HEARTBEAT_TIMEOUT = 4004;

export const lockIdArg = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe("Lock id returned by start_work while this project is marked busy.");

export const execInputSchema = z.object({
  command: z
    .string()
    .min(1)
    .max(32_768)
    .describe("Shell command to run on the paired device."),
  cwd: z
    .string()
    .min(1)
    .max(4096)
    .optional()
    .describe("Working directory inside the device workspace. Defaults to the workspace root."),
  timeoutMs: z
    .number()
    .int()
    .min(100)
    .max(MAX_EXEC_TIMEOUT_MS)
    .optional()
    .describe(
      `Maximum run time in milliseconds before the process is killed (default ${DEFAULT_EXEC_TIMEOUT_MS}, max ${MAX_EXEC_TIMEOUT_MS}).`
    ),
  yieldTimeMs: z
    .number()
    .int()
    .min(100)
    .max(60_000)
    .optional()
    .describe(
      "How long to wait for the command to finish before returning a sessionId for a still-running process (default 10000)."
    ),
  lockId: lockIdArg,
  device: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe("Portal or device name or id. Optional when exactly one portal or device is online."),
});
export type ExecInput = z.infer<typeof execInputSchema>;

export const execArgsSchema = execInputSchema.omit({ device: true });
export type ExecArgs = z.infer<typeof execArgsSchema>;

export const startProcessSchema = z.object({
  command: z.string().min(1).max(32_768).describe("Shell command to start."),
  cwd: z
    .string()
    .min(1)
    .max(4096)
    .optional()
    .describe("Working directory inside the device workspace. Defaults to the workspace root."),
  lockId: lockIdArg,
});

export const readProcessSchema = z.object({
  sessionId: z.string().min(1).describe("Process session id returned by start_process or exec."),
  lockId: lockIdArg,
  cursor: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Opaque output cursor from the previous read; omit to start from the beginning."),
  waitMs: z
    .number()
    .int()
    .min(0)
    .max(30_000)
    .optional()
    .describe("Wait up to this long for new output or process exit (default 0)."),
});

export const sendInputSchema = z.object({
  sessionId: z.string().min(1).describe("Process session id."),
  input: z.string().max(64 * 1024).describe("Text to write to the process stdin."),
  newline: z
    .boolean()
    .optional()
    .describe("Append a newline if the input does not end with one (default true)."),
  lockId: lockIdArg,
});

export const stopProcessSchema = z.object({
  sessionId: z.string().min(1).describe("Process session id."),
  signal: z
    .enum(["SIGINT", "SIGTERM", "SIGKILL"])
    .optional()
    .describe("Signal to send first (default SIGTERM)."),
  lockId: lockIdArg,
});

export const startWorkSchema = z.object({
  note: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .describe("Short description of the work being started on this project."),
});

export const finishWorkSchema = z.object({
  lockId: lockIdArg,
  force: z
    .boolean()
    .optional()
    .describe("Clear the busy sign without the lockId. Use this only if the user asks."),
});

export const historySchema = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe("Maximum number of recent records to return (default 20, max 100)."),
});

export const listSessionsSchema = z.object({});

export const getConfigSchema = z.object({});

/** Shared schema for a workspace-relative path on a device. */
export const fsPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .describe("Workspace-relative path, or an absolute path inside the workspace.");

const readRange = {
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("1-based line to start from; use it to continue a truncated read."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(10_000)
    .optional()
    .describe("Maximum lines to show (default 2000)."),
};

export const readFileSchema = z.object({
  path: fsPathSchema.optional().describe("File to read. Pass either path or files."),
  ...readRange,
  files: z
    .array(z.object({ path: fsPathSchema.describe("File to read."), ...readRange }))
    .min(1)
    .max(20)
    .optional()
    .describe("Read several files in one call, sharing a 100KB output limit. Pass either path or files."),
});

export const attachFileSchema = z.object({
  path: fsPathSchema.describe(
    "Workspace file to retrieve as MCP content (image, PDF, audio, or bounded text). Use sparingly; prefer read for text/code files."
  ),
});

export const writeFileSchema = z.object({
  path: fsPathSchema.describe("File to create or overwrite."),
  content: z.string().max(2 * 1024 * 1024).describe("File content."),
  append: z
    .boolean()
    .optional()
    .describe("Append to the file instead of replacing it (creates the file if missing)."),
  lockId: lockIdArg,
});

export const editOperationSchema = z.object({
  oldText: z
    .string()
    .min(1)
    .describe(
      "Exact text for one targeted replacement. It must be unique in the original file and must not overlap any other edits."
    ),
  newText: z.string().describe("Replacement text for this targeted edit."),
});

export const editFileSchema = z.object({
  path: fsPathSchema.describe("File to edit."),
  edits: z
    .array(editOperationSchema)
    .min(1)
    .max(100)
    .describe(
      "One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits; merge nearby changes into one edit."
    ),
  lockId: lockIdArg,
});

export const listDirectorySchema = z.object({
  path: fsPathSchema.describe("Directory to list."),
});

export const findPathsSchema = z.object({
  pattern: z.string().min(1).max(1024).describe("Glob pattern or name substring to search for."),
  searchRoot: fsPathSchema.optional().describe("Directory to search under (default: workspace root)."),
});

export const grepFilesSchema = z.object({
  pattern: z.string().min(1).max(1024).describe("Regular expression (or literal text) to match."),
  path: fsPathSchema.optional().describe("Directory to search under (default: workspace root)."),
  glob: z.string().max(1024).optional().describe("Glob filter for files to search (default: **/*)."),
  ignoreCase: z.boolean().optional().describe("Match case-insensitively."),
  context: z.number().int().min(0).max(10).optional().describe("Lines of context around each match (default 3)."),
  literal: z.boolean().optional().describe("Treat the pattern as literal text, not a regex."),
});

const deviceArg = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe("Portal or device name or id. Optional when exactly one portal or device is online.");

export const readInputSchema = readFileSchema.extend({ device: deviceArg });
export const attachFileInputSchema = attachFileSchema.extend({ device: deviceArg });
export const writeInputSchema = writeFileSchema.extend({ device: deviceArg });
export const editInputSchema = editFileSchema.extend({ device: deviceArg });
export const listDirectoryInputSchema = listDirectorySchema.extend({ device: deviceArg });
export const findPathsInputSchema = findPathsSchema.extend({ device: deviceArg });
export const grepFilesInputSchema = grepFilesSchema.extend({ device: deviceArg });

export const getMoreResultsInputSchema = z.object({
  sessionId: z.string().min(1).describe("Search session id returned by find or grep."),
  length: z
    .number()
    .int()
    .min(1)
    .max(1000)
    .optional()
    .describe("Maximum results in this page (default 100)."),
  device: deviceArg,
});

export const stopSearchInputSchema = z.object({
  sessionId: z.string().min(1).describe("Search session id to cancel."),
  device: deviceArg,
});

export const getMoreResultsArgsSchema = getMoreResultsInputSchema.omit({ device: true });
export const stopSearchArgsSchema = stopSearchInputSchema.omit({ device: true });

export const startProcessInputSchema = startProcessSchema.extend({ device: deviceArg });
export const readProcessInputSchema = readProcessSchema.extend({ device: deviceArg });
export const sendInputInputSchema = sendInputSchema.extend({ device: deviceArg });
export const stopProcessInputSchema = stopProcessSchema.extend({ device: deviceArg });
export const listSessionsInputSchema = listSessionsSchema.extend({ device: deviceArg });
export const getConfigInputSchema = getConfigSchema.extend({ device: deviceArg });
export const startWorkInputSchema = startWorkSchema.extend({ device: deviceArg });
export const finishWorkInputSchema = finishWorkSchema.extend({ device: deviceArg });
export const historyInputSchema = historySchema.extend({ device: deviceArg });

export const textContentSchema = z.object({
  type: z.literal("text"),
  text: z.string(),
});

export const imageContentSchema = z.object({
  type: z.literal("image"),
  data: z.string(),
  mimeType: z.string(),
});

export const audioContentSchema = z.object({
  type: z.literal("audio"),
  data: z.string(),
  mimeType: z.string(),
});

const textResourceContentsSchema = z.object({
  uri: z.string().min(1),
  mimeType: z.string().optional(),
  text: z.string(),
});

const blobResourceContentsSchema = z.object({
  uri: z.string().min(1),
  mimeType: z.string().optional(),
  blob: z.string(),
});

export const resourceContentSchema = z.object({
  type: z.literal("resource"),
  resource: z.union([textResourceContentsSchema, blobResourceContentsSchema]),
});

export const toolContentSchema = z.discriminatedUnion("type", [
  textContentSchema,
  imageContentSchema,
  audioContentSchema,
  resourceContentSchema,
]);

export const deviceToolResultSchema = z.object({
  content: z.array(toolContentSchema).min(1),
  isError: z.boolean().optional(),
  structuredContent: z.record(z.string(), z.unknown()).optional(),
});
export type DeviceToolResult = z.infer<typeof deviceToolResultSchema>;

/** Builds a text-only MCP tool result, omitting isError when false. */
export function textToolResult(text: string, isError = false): DeviceToolResult {
  return isError
    ? { content: [{ type: "text", text }], isError: true }
    : { content: [{ type: "text", text }] };
}

export const helloMessageSchema = z.object({
  type: z.literal("hello"),
  protocolVersion: z.number().int().positive(),
  deviceId: z.string().min(1),
  name: z.string().min(1),
  platform: z.string().min(1),
  arch: z.string().min(1),
  cliVersion: z.string().min(1),
  workspaceRoots: z.array(z.string().min(1)).max(32),
  capabilities: z.array(z.string().min(1)).max(64),
  portalId: portalIdSchema.optional(),
  portalName: portalNameSchema.optional(),
});
export type HelloMessage = z.infer<typeof helloMessageSchema>;

export const welcomeMessageSchema = z.object({
  type: z.literal("welcome"),
  protocolVersion: z.number().int(),
  serverTime: z.string(),
});
export type WelcomeMessage = z.infer<typeof welcomeMessageSchema>;

export const callMessageSchema = z.object({
  type: z.literal("call"),
  id: z.string().min(1),
  tool: z.string().min(1),
  args: z.unknown(),
  deadlineMs: z.number().int().positive(),
});
export type CallMessage = z.infer<typeof callMessageSchema>;

export const cancelMessageSchema = z.object({
  type: z.literal("cancel"),
  id: z.string().min(1),
  reason: z.string(),
});
export type CancelMessage = z.infer<typeof cancelMessageSchema>;

export const pingMessageSchema = z.object({
  type: z.literal("ping"),
  id: z.string().min(1),
});
export type PingMessage = z.infer<typeof pingMessageSchema>;

export const pongMessageSchema = z.object({
  type: z.literal("pong"),
  id: z.string().min(1),
});
export type PongMessage = z.infer<typeof pongMessageSchema>;

export const resultMessageSchema = z.object({
  type: z.literal("result"),
  id: z.string().min(1),
  ok: z.boolean(),
  result: deviceToolResultSchema.optional(),
  error: z.string().optional(),
});
export type ResultMessage = z.infer<typeof resultMessageSchema>;

export const deviceToServerMessageSchema = z.discriminatedUnion("type", [
  helloMessageSchema,
  pongMessageSchema,
  resultMessageSchema,
]);
export type DeviceToServerMessage = z.infer<typeof deviceToServerMessageSchema>;

export const serverToDeviceMessageSchema = z.discriminatedUnion("type", [
  welcomeMessageSchema,
  callMessageSchema,
  cancelMessageSchema,
  pingMessageSchema,
]);
export type ServerToDeviceMessage = z.infer<typeof serverToDeviceMessageSchema>;
