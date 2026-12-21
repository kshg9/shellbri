import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configPath, deleteConfig, readConfig, writeConfig } from "../src/config.js";

const tempDirs: string[] = [];

function withTempConfigHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shellbri-config-"));
  tempDirs.push(dir);
  vi.stubEnv("XDG_CONFIG_HOME", dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("device config file", () => {
  it("writes credentials atomically with restrictive modes and reads them back", () => {
    withTempConfigHome();
    const config = {
      origin: "http://localhost:8787",
      deviceId: "device-1",
      credential: "secret-credential",
      name: "my laptop",
      platform: "linux-x64",
      protocolVersion: 1,
      createdAt: "2026-12-21T00:00:00.000Z",
      workspaceRoots: ["/home/user"],
    };
    writeConfig(config);

    const dir = configPath().replace("/device.json", "");
    const stat = fs.statSync(dir);
    expect(stat.mode & 0o777).toBe(0o700);

    const fileStat = fs.statSync(configPath());
    expect(fileStat.mode & 0o777).toBe(0o600);

    expect(readConfig()).toEqual(config);
  });

  it("returns null when there is no config yet", () => {
    withTempConfigHome();
    expect(readConfig()).toBeNull();
  });

  it("deletes the config file", () => {
    withTempConfigHome();
    writeConfig({
      origin: "http://localhost:8787",
      deviceId: "device-1",
      credential: "c",
      name: "n",
      platform: "p",
      protocolVersion: 1,
      createdAt: "2026-12-21T00:00:00.000Z",
      workspaceRoots: [],
    });
    deleteConfig();
    expect(readConfig()).toBeNull();
  });
});
