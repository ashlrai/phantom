import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("node decision documentation punctuation", () => {
  it("uses plain punctuation and retains the session environment reference", () => {
    const document = readFileSync("docs/NODES.md", "utf8");
    expect(document).not.toContain("—");
    expect(document).toContain("providerSessionEnv");
  });
});
