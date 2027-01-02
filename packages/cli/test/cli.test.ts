import { describe, expect, it } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { CLI_VERSION, formatHelp, runCli } from "../src/index.js";

describe("CLI version and help", () => {
  it("prints the package version for --version and -v", async () => {
    expect(CLI_VERSION).toBe(packageJson.version);

    const longOut: string[] = [];
    await runCli(["--version"], (line) => longOut.push(line));
    expect(longOut).toEqual([packageJson.version]);

    const shortOut: string[] = [];
    await runCli(["-v"], (line) => shortOut.push(line));
    expect(shortOut).toEqual([packageJson.version]);
  });

  it("shows the package version on the first line of help", async () => {
    const out: string[] = [];
    await runCli(["help"], (line) => out.push(line));
    const firstLine = out.join("\n").split("\n")[0];
    expect(firstLine).toContain(packageJson.version);
    expect(formatHelp().split("\n")[0]).toContain(packageJson.version);
  });
});
