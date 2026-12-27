import { describe, expect, it } from "vitest";
import { truncateTail } from "../src/truncate.js";

describe("truncateTail", () => {
  it("leaves content untouched when it fits both caps", () => {
    const content = "alpha\nbeta\ngamma\n";
    const result = truncateTail(content);
    expect(result).toEqual({
      content,
      truncated: false,
      truncatedBy: null,
      totalLines: 3,
      totalBytes: Buffer.byteLength(content, "utf8"),
      outputLines: 3,
      outputBytes: Buffer.byteLength(content, "utf8"),
      firstLineExceedsLimit: false,
      maxLines: 2000,
      maxBytes: 50 * 1024,
    });
  });

  it("keeps the last complete lines when the line cap is hit", () => {
    const content = Array.from({ length: 10 }, (_, index) => `line ${index}`).join("\n");
    const result = truncateTail(content, { maxLines: 4 });
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toBe("lines");
    expect(result.content).toBe("line 6\nline 7\nline 8\nline 9");
    expect(result.totalLines).toBe(10);
    expect(result.outputLines).toBe(4);
    expect(result.outputBytes).toBe(Buffer.byteLength(result.content, "utf8"));
    expect(result.firstLineExceedsLimit).toBe(false);
  });

  it("keeps the last complete lines that fit the byte cap", () => {
    const content = "aaaa\nbbbb\ncccc\ndddd\n";
    const result = truncateTail(content, { maxBytes: 10 });
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toBe("bytes");
    // "cccc\ndddd" is 9 bytes; adding "bbbb\n" would exceed 10.
    expect(result.content).toBe("cccc\ndddd");
    expect(result.totalLines).toBe(4);
    expect(result.outputLines).toBe(2);
    expect(result.outputBytes).toBe(9);
  });

  it("truncates an oversized final line to the UTF-8-safe byte tail", () => {
    const content = `first\n${"é".repeat(12)}tail`;
    const result = truncateTail(content, { maxBytes: 11 });
    expect(result.truncated).toBe(true);
    expect(result.truncatedBy).toBe("bytes");
    expect(result.firstLineExceedsLimit).toBe(true);
    expect(result.outputLines).toBe(1);
    expect(result.outputBytes).toBeLessThanOrEqual(11);
    expect(result.content.endsWith("tail")).toBe(true);
    expect(result.content).not.toContain("\uFFFD");
    // 3 two-byte "é" chars + "tail" = 10 bytes.
    expect(result.content).toBe("ééétail");
  });

  it("skips a multi-byte UTF-8 boundary without emitting replacement chars", () => {
    // Each emoji is 4 UTF-8 bytes; a 3-byte budget cannot fit one.
    expect(truncateTail("😀😀", { maxBytes: 3, maxLines: 1 }).content).toBe("");
    expect(truncateTail("😀😀", { maxBytes: 4, maxLines: 1 }).content).toBe("😀");
    expect(truncateTail("😀😀", { maxBytes: 5, maxLines: 1 }).content).toBe("😀");

    // 3-byte characters: budget lands inside the continuation bytes.
    const euros = truncateTail("€€", { maxBytes: 4, maxLines: 1 });
    expect(euros.content).toBe("€");
    expect(euros.outputBytes).toBe(3);
    expect(truncateTail("€€", { maxBytes: 2, maxLines: 1 }).content).toBe("");
  });

  it("handles a single line that exceeds maxLines without dropping its tail", () => {
    const content = "x".repeat(100);
    const result = truncateTail(content, { maxLines: 1, maxBytes: 10 });
    expect(result.content).toBe("x".repeat(10));
    expect(result.firstLineExceedsLimit).toBe(true);
  });
});
