import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface DeviceConfig {
  origin: string;
  deviceId: string;
  credential: string;
  name: string;
  platform: string;
  protocolVersion: number;
  createdAt: string;
  workspaceRoots: string[];
}

export function configDir(): string {
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    if (!appData) throw new Error("APPDATA is not set.");
    return path.join(appData, "shellbri");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "shellbri");
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  const base = xdg && xdg.length > 0 ? xdg : path.join(os.homedir(), ".config");
  return path.join(base, "shellbri");
}

export function configPath(): string {
  return path.join(configDir(), "device.json");
}

export function readConfig(): DeviceConfig | null {
  const file = configPath();
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Could not parse ${file}. Run shellbri connect again.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid config in ${file}. Run shellbri connect again.`);
  }

  const config = parsed as Record<string, unknown>;
  if (
    typeof config.origin !== "string" ||
    typeof config.deviceId !== "string" ||
    typeof config.credential !== "string" ||
    typeof config.name !== "string" ||
    typeof config.platform !== "string" ||
    typeof config.protocolVersion !== "number" ||
    typeof config.createdAt !== "string"
  ) {
    throw new Error(`Invalid config in ${file}. Run shellbri connect again.`);
  }

  // Pre-workspace configs are upgraded in memory; connect persists the root.
  const workspaceRoots =
    Array.isArray(config.workspaceRoots) &&
    config.workspaceRoots.every((root) => typeof root === "string")
      ? config.workspaceRoots
      : [];

  return {
    origin: config.origin,
    deviceId: config.deviceId,
    credential: config.credential,
    name: config.name,
    platform: config.platform,
    protocolVersion: config.protocolVersion,
    createdAt: config.createdAt,
    workspaceRoots,
  };
}

export function writeConfig(config: DeviceConfig): void {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best effort on platforms that do not support POSIX modes.
  }

  const file = configPath();
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(temp, 0o600);
  } catch {
    // Best effort on platforms that do not support POSIX modes.
  }
  fs.renameSync(temp, file);
}

export function deleteConfig(): void {
  fs.rmSync(configPath(), { force: true });
}
