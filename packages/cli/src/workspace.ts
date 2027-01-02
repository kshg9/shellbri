import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Derives a deterministic portal identity from a canonical workspace folder path.
 * The id is a 16-char hex prefix of SHA-256(fullPath); the name is the folder basename.
 */
export function portalIdentity(workspaceRoot: string): { portalId: string; portalName: string } {
  const portalId = crypto.createHash("sha256").update(workspaceRoot).digest("hex").slice(0, 16);
  const rawName = (path.basename(workspaceRoot) || workspaceRoot).trim();
  const portalName = (rawName.length > 0 ? rawName : "workspace").slice(0, 100);
  return { portalId, portalName };
}

/** Resolves workspace paths to real directories, rejecting missing ones. */
export function resolveWorkspaceRoots(inputs: string[]): string[] {
  const roots: string[] = [];
  for (const input of inputs) {
    const resolved = path.resolve(input);
    let real: string;
    try {
      real = fs.realpathSync(resolved);
    } catch {
      throw new Error(`Workspace directory does not exist: ${resolved}`);
    }
    if (!fs.statSync(real).isDirectory()) {
      throw new Error(`Workspace path is not a directory: ${resolved}`);
    }
    if (!roots.includes(real)) roots.push(real);
  }
  if (roots.length === 0) {
    throw new Error("No workspace directory is configured.");
  }
  return roots;
}

/** Resolves a command working directory inside the workspace roots. */
export function resolveCwd(
  roots: string[],
  requested?: string
): { ok: true; cwd: string } | { ok: false; message: string } {
  const primary = roots[0]!;
  const candidate = requested === undefined ? primary : path.resolve(primary, requested);
  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    return { ok: false, message: `Working directory does not exist: ${candidate}` };
  }
  if (!fs.statSync(real).isDirectory()) {
    return { ok: false, message: `Not a directory: ${candidate}` };
  }
  const allowed = roots.some((root) => {
    const relative = path.relative(root, real);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  });
  if (!allowed) {
    return {
      ok: false,
      message: `Working directory must be inside a workspace root (${roots.join(", ")}): ${real}`,
    };
  }
  return { ok: true, cwd: real };
}
