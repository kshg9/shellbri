import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configDir } from "./config.js";

/**
 * Local safety policy for the daemon. This is defense-in-depth, not an OS
 * sandbox: exec still runs with the daemon user's permissions.
 */
export interface Policy {
  workspaceRoots: string[];
  /** When true, exec and mutating/process-control tools are refused. */
  readOnly: boolean;
  /** Directories that file tools refuse to read or write. */
  blockedPaths: string[];
  /** Regex patterns that exec/start_process refuse to run. */
  blockedCommands: string[];
}

/** Tool names refused when the daemon runs in read-only mode. */
export const READ_ONLY_BLOCKED_TOOLS = [
  "exec",
  "write",
  "edit",
  "start_process",
  "send_input",
  "stop_process",
  "start_work",
  "finish_work",
] as const;

const DEFAULT_BLOCKED_COMMANDS = [
  // rm -rf / or rm -rf /*
  "\\brm\\s+-[a-zA-Z]*r[a-zA-Z]*f?\\s+(/|/\\*)\\s*$",
  "\\bmkfs(\\.|\\s)",
  "\\bdd\\s+.*\\bof=/dev/",
  "\\b(shutdown|reboot|halt|poweroff)\\b",
  // classic fork bomb
  ":\\s*\\(\\s*\\)\\s*\\{\\s*:\\s*\\|\\s*:\\s*&\\s*\\}\\s*;\\s*:",
];

function realOrResolved(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/** Builds the daemon policy from workspace roots, the config dir, and env. */
export function buildPolicy(
  workspaceRoots: string[],
  options: { readOnly?: boolean } = {}
): Policy {
  const blocked = new Set<string>();
  blocked.add(realOrResolved(configDir()));
  const home = os.homedir();
  for (const relative of [
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".password-store",
    ".config/gcloud",
    ".config/shellbri",
  ]) {
    blocked.add(realOrResolved(path.join(home, relative)));
  }

  const extra = process.env.SHELLBRI_BLOCKED_COMMANDS;
  const extraPatterns =
    extra !== undefined
      ? extra
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
      : [];

  return {
    workspaceRoots,
    readOnly: options.readOnly ?? false,
    blockedPaths: [...blocked],
    blockedCommands: [...DEFAULT_BLOCKED_COMMANDS, ...extraPatterns],
  };
}

/** Returns a reason when a command matches a blocked pattern, else null. */
export function checkCommand(blockedCommands: string[], command: string): string | null {
  for (const pattern of blockedCommands) {
    try {
      if (new RegExp(pattern, "i").test(command)) {
        return `command matches blocked pattern: ${pattern}`;
      }
    } catch {
      // Ignore an invalid user-supplied pattern.
    }
  }
  return null;
}

/** Non-secret description of the daemon policy for the get_config tool. */
export function describePolicy(policy: Policy): string {
  return JSON.stringify(
    {
      workspaceRoots: policy.workspaceRoots,
      readOnly: policy.readOnly,
      blockedPaths: policy.blockedPaths,
      blockedCommands: policy.blockedCommands,
      note: "exec and start_process run with the daemon user's permissions. This policy is defense-in-depth, not an OS sandbox.",
    },
    null,
    2
  );
}
