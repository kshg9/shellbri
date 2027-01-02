#!/usr/bin/env node
import { spawn } from "node:child_process";
import os from "node:os";
import {
  ApiError,
  createPkce,
  normalizeOrigin,
  pollDevice,
  revokeCredential,
  sleep,
  startDevice,
  type PollResponse,
} from "./api.js";
import {
  configPath,
  deleteConfig,
  readConfig,
  writeConfig,
  type DeviceConfig,
} from "./config.js";
import { attachAuditLog, auditLogPath } from "./audit.js";
import { DeviceDaemon } from "./daemon.js";
import { resolveWorkspaceRoots } from "./exec.js";
import { DaemonEventBus } from "./events.js";
import { AuditTui, attachPlainLog } from "./tui.js";
import { setShellWrapper } from "./process-sessions.js";
import packageJson from "../package.json" with { type: "json" };

type Flags = Map<string, string | true>;

function parseArgs(argv: string[]): { command: string; flags: Flags } {
  const [command = "help", ...rest] = argv;
  const flags: Flags = new Map();

  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!;
    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected argument: ${arg}`);
    }
    const equals = arg.indexOf("=");
    if (equals !== -1) {
      flags.set(arg.slice(2, equals), arg.slice(equals + 1));
      continue;
    }
    const name = arg.slice(2);
    const next = rest[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(name, next);
      index++;
    } else {
      flags.set(name, true);
    }
  }

  return { command, flags };
}

function flagString(flags: Flags, name: string): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function openBrowser(url: string): void {
  const command =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {
      // Opening a browser is best effort; the URL is printed too.
    });
    child.unref();
  } catch {
    // Ignore missing browser helpers.
  }
}

export const CLI_VERSION: string = packageJson.version;

export function formatHelp(): string {
  return `shellbri ${CLI_VERSION}
Connect local machines to your shellbri MCP server.

Usage:
  shellbri connect [--url <origin>] [--name <name>] [--workspace <dir>] [--force] [--no-open] [--no-daemon] [--plain] [--read-only]
  shellbri daemon  [--workspace <dir>] [--plain] [--read-only] [--shell-wrapper <command>]
  shellbri logout [--url <origin>]
  shellbri status
  shellbri help
  shellbri --version | -v

Commands:
  connect   Pair a device (or reuse the saved pairing) and keep it connected
  daemon    Connect with the saved pairing, without re-pairing
  logout    Revoke the saved device credential and remove it locally
  status    Show the saved device without printing its credential

Options:
  --url <origin>       Server origin (default: saved pairing or http://localhost:8787)
  --name <name>        Device name used when pairing (default: hostname)
  --workspace <dir>    Workspace root for file/command tools (default: current directory)
  --force              Pair a new device even when a pairing already exists
  --no-open            Do not open the browser during pairing
  --no-daemon          Pair only, then exit without keeping the device connected
  --plain              Disable the inline audit TUI and print one-line tool logs instead
  --read-only          Block exec and mutating/process-control tools (read/search only)
  --shell-wrapper <c>  Prefix every command, e.g. "nix develop -c" (env: SHELLBRI_SHELL_WRAPPER)
  --debug              Print daemon connection debug logs to stderr
  --version, -v        Print the CLI version

Environment:
  SHELLBRI_URL   Default server origin (default: http://localhost:8787)
`;
}

function printHelp(): void {
  console.log(formatHelp());
}

/** Pairs a new device, stores its credential, and reports where it was saved. */
async function pairDevice(
  flags: Flags,
  origin: string,
  workspaceRoots: string[]
): Promise<DeviceConfig> {
  const name = flagString(flags, "name") ?? os.hostname();
  const platform = `${process.platform}-${process.arch}`;
  const pkce = createPkce();

  const started = await startDevice(origin, {
    name,
    platform,
    protocolVersion: 1,
    codeChallenge: pkce.challenge,
  });

  console.log("Open this URL in your browser to approve this device:");
  console.log(`  ${started.verification_uri}`);
  console.log("");
  console.log("Confirm this code matches the one shown in the browser:");
  console.log(`  ${started.user_code}`);
  console.log("");
  console.log("Waiting for approval...");

  if (!flags.has("no-open")) {
    openBrowser(started.verification_uri);
  }

  const deadline = Date.now() + started.expires_in * 1000;
  let intervalMs = started.interval * 1000;

  while (Date.now() < deadline) {
    await sleep(intervalMs);

    let result: PollResponse;
    try {
      result = await pollDevice(origin, started.device_code, pkce.verifier);
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status >= 500) continue;
        if (error.code === "access_denied") {
          throw new Error("Pairing was denied in the browser.");
        }
        if (error.code === "expired_token") {
          throw new Error("The pairing code expired. Run shellbri connect again.");
        }
        throw new Error(`Pairing failed: ${error.message}`);
      }
      // Network hiccup: keep polling until the code expires.
      continue;
    }

    if (result.status === "approved") {
      const config: DeviceConfig = {
        origin,
        deviceId: result.device_id,
        credential: result.credential,
        name: result.name,
        platform: result.platform,
        protocolVersion: result.protocol_version,
        createdAt: new Date().toISOString(),
        workspaceRoots,
      };
      writeConfig(config);
      console.log("");
      console.log(`Paired "${config.name}" with ${origin}.`);
      console.log(`Saved device credentials to ${configPath()}`);
      return config;
    }

    intervalMs = result.interval * 1000;
  }

  throw new Error("Timed out waiting for approval. Run shellbri connect again.");
}

function pickWorkspaceRoots(flags: Flags, config: DeviceConfig): string[] {
  const workspace = flagString(flags, "workspace");
  const inputs =
    workspace !== undefined
      ? [workspace]
      : config.workspaceRoots.length > 0
        ? config.workspaceRoots
        : [process.cwd()];
  return resolveWorkspaceRoots(inputs);
}

/** Keeps the daemon running until the user stops it or the credential dies. */
async function runDaemon(
  config: DeviceConfig,
  flags: Flags,
  overrideWorkspaceRoots?: string[]
): Promise<void> {
  const workspaceRoots = overrideWorkspaceRoots ?? pickWorkspaceRoots(flags, config);
  const readOnly = flags.has("read-only");
  const wrapper = flagString(flags, "shell-wrapper") ?? process.env.SHELLBRI_SHELL_WRAPPER ?? "";
  // Split on whitespace only; quoted arguments are not supported.
  setShellWrapper(wrapper.split(/\s+/).filter(Boolean));
  const events = new DaemonEventBus();
  const useTui = process.stdout.isTTY && process.stdin.isTTY && !flags.has("plain");
  let tui: AuditTui | null = null;
  const daemon = new DeviceDaemon(config, {
    cliVersion: packageJson.version,
    workspaceRoots,
    readOnly,
    debug: flags.has("debug"),
    events,
    ...(useTui ? { log: () => undefined, errorLog: () => undefined } : {}),
  });
  const detachAudit = attachAuditLog(events, { portalId: daemon.portalId });
  let detachPlain: (() => void) | null = null;

  let stoppedBySignal = false;
  const stop = (): void => {
    stoppedBySignal = true;
    if (!useTui) console.log("Stopping daemon...");
    daemon.stop();
    tui?.stop();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);

  try {
    if (useTui) {
      tui = new AuditTui({
        events,
        deviceName: config.name,
        workspaceRoots,
        readOnly,
        onTogglePause: () => {
          daemon.togglePaused();
        },
        onKillCall: (callId) => {
          daemon.cancelCall(callId);
        },
        onQuit: () => {
          daemon.stop();
        },
      });
      tui.start();
    } else {
      detachPlain = attachPlainLog(events, (line) => console.log(line), {
        readOnly,
        workspaceRoots,
        auditLogPath: auditLogPath(),
      });
    }
    await daemon.run();
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    tui?.stop();
    detachPlain?.();
    detachAudit();
  }
  if (stoppedBySignal && !useTui) console.log("Daemon stopped.");
}

async function connect(flags: Flags): Promise<void> {
  const existing = readConfig();
  const explicitUrl = flagString(flags, "url") ?? process.env.SHELLBRI_URL;
  const origin = normalizeOrigin(
    explicitUrl !== undefined ? explicitUrl : existing ? existing.origin : "http://localhost:8787"
  );

  let config: DeviceConfig;
  const workspaceRoots = resolveWorkspaceRoots([
    flagString(flags, "workspace") ?? process.cwd(),
  ]);

  if (existing && existing.origin === origin && !flags.has("force")) {
    console.log(`Already paired as "${existing.name}" with ${origin}.`);
    config = existing;
  } else {
    if (existing && !flags.has("force")) {
      console.log(`Re-pairing to ${origin} (saved pairing is ${existing.origin}).`);
    }
    config = await pairDevice(flags, origin, workspaceRoots);
  }

  if (flags.has("no-daemon")) {
    console.log(
      flags.has("read-only")
        ? "Run `shellbri daemon --read-only` to keep this device connected in read-only mode."
        : "Run `shellbri daemon` to keep this device connected."
    );
    return;
  }
  await runDaemon(config, flags, workspaceRoots);
}

async function daemon(flags: Flags): Promise<void> {
  const config = readConfig();
  if (!config) {
    throw new Error("Not paired. Run shellbri connect first.");
  }
  await runDaemon(config, flags);
}

async function logout(flags: Flags): Promise<void> {
  const config = readConfig();
  if (!config) {
    console.log("Not paired. Run shellbri connect first.");
    return;
  }

  const requestedOrigin = flagString(flags, "url");
  const origin = requestedOrigin ? normalizeOrigin(requestedOrigin) : config.origin;
  if (origin !== config.origin) {
    throw new Error(
      `Refusing to send the saved credential to ${origin}. Run shellbri connect --url ${origin} to re-pair.`
    );
  }

  try {
    await revokeCredential(origin, config.credential);
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      console.log("The server no longer recognizes this device; removing local credentials.");
    } else {
      throw error;
    }
  }

  deleteConfig();
  console.log(`Logged out ${config.name} from ${origin}.`);
}

function showStatus(): void {
  const config = readConfig();
  if (!config) {
    console.log("Not paired. Run shellbri connect first.");
    return;
  }

  console.log(`Server:       ${config.origin}`);
  console.log(`Device:       ${config.name} (${config.deviceId})`);
  console.log(`Platform:     ${config.platform}`);
  console.log(`Protocol:     ${config.protocolVersion}`);
  console.log(`Paired:       ${config.createdAt}`);
  console.log(`Workspace:    ${config.workspaceRoots.join(", ") || "(current directory at start)"}`);
  console.log(`Credentials:  ${configPath()}`);
  console.log(`Audit log:    ${auditLogPath()}`);
  console.log("");
  console.log("Run `shellbri daemon` to connect this device.");
}

export async function runCli(
  argv: string[],
  log: (line: string) => void = (line) => console.log(line)
): Promise<void> {
  const { command, flags } = parseArgs(argv);

  switch (command) {
    case "connect":
      await connect(flags);
      return;
    case "daemon":
      await daemon(flags);
      return;
    case "logout":
      await logout(flags);
      return;
    case "status":
      showStatus();
      return;
    case "--version":
    case "-v":
      log(CLI_VERSION);
      return;
    case "help":
    case "--help":
    case "-h":
      log(formatHelp());
      return;
    default:
      printHelp();
      throw new Error(`Unknown command: ${command}`);
  }
}

if (!process.env.VITEST) {
  runCli(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`shellbri: ${message}`);
    process.exitCode = 1;
  });
}
