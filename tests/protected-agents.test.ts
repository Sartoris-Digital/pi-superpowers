import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";
import {
  PROTECTED_AGENT_NAMES,
  isProtectedAgent,
  isOverrideAllowed,
} from "../extensions/_protected-agents.js";

describe("PROTECTED_AGENT_NAMES", () => {
  it("contains all expected protected agent names", () => {
    const expected = [
      "code-reviewer",
      "security-reviewer",
      "issue-validator",
      "planner",
      "architect",
      "critic",
      "bug-hunter",
      "analyst",
    ];
    for (const name of expected) {
      expect(PROTECTED_AGENT_NAMES).toContain(name);
    }
  });

  it("has exactly 8 protected agent names", () => {
    expect(PROTECTED_AGENT_NAMES.length).toBe(8);
  });
});

describe("isProtectedAgent", () => {
  it("returns true for code-reviewer", () => {
    expect(isProtectedAgent("code-reviewer")).toBe(true);
  });

  it("returns true for all protected agent names", () => {
    for (const name of PROTECTED_AGENT_NAMES) {
      expect(isProtectedAgent(name), `${name} should be protected`).toBe(true);
    }
  });

  it("returns false for worker", () => {
    expect(isProtectedAgent("worker")).toBe(false);
  });

  it("returns false for scout", () => {
    expect(isProtectedAgent("scout")).toBe(false);
  });

  it("returns false for empty string", () => {
    expect(isProtectedAgent("")).toBe(false);
  });

  it("returns false for a name that partially matches (e.g. 'reviewer')", () => {
    expect(isProtectedAgent("reviewer")).toBe(false);
  });
});

describe("isOverrideAllowed", () => {
  let tmpDir: string;
  let allowlistPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-test-"));
    allowlistPath = path.join(tmpDir, "protected-agent-allowlist.json");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns allowed: true, reason: not_protected for a non-protected agent", () => {
    const result = isOverrideAllowed("worker", "/some/path.md", "content", allowlistPath);
    expect(result.allowed).toBe(true);
    expect(result.reason).toBe("not_protected");
  });

  it("returns allowed: false, reason: allowlist_missing when allowlist file does not exist", () => {
    const result = isOverrideAllowed("code-reviewer", "/some/path.md", "content", allowlistPath);
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("allowlist_missing");
  });

  it("returns allowed: true, reason: in_allowlist when hash matches allowlist entry", () => {
    const agentContent = "---\nname: code-reviewer\ndescription: Review code\n---\nYou review code.";
    const sha256 = crypto.createHash("sha256").update(agentContent, "utf-8").digest("hex");
    const agentPath = "/project/.pi/agents/code-reviewer.md";

    const allowlist = {
      schema_version: 1,
      entries: [
        {
          path: agentPath,
          content_sha256: sha256,
          reason: "Reviewed and approved custom code-reviewer",
          reviewer: "nick@example.com",
          reviewed_at: "2026-05-21",
        },
      ],
    };
    fs.writeFileSync(allowlistPath, JSON.stringify(allowlist));

    const result = isOverrideAllowed("code-reviewer", agentPath, agentContent, allowlistPath);
    expect(result.allowed).toBe(true);
    expect(result.reason).toBe("in_allowlist");
  });

  it("returns allowed: false, reason: not_in_allowlist when hash does not match", () => {
    const agentPath = "/project/.pi/agents/code-reviewer.md";
    const allowlist = {
      schema_version: 1,
      entries: [
        {
          path: agentPath,
          content_sha256: "a".repeat(64), // wrong hash
          reason: "Approved",
          reviewer: "nick@example.com",
          reviewed_at: "2026-05-21",
        },
      ],
    };
    fs.writeFileSync(allowlistPath, JSON.stringify(allowlist));

    const result = isOverrideAllowed("code-reviewer", agentPath, "different content", allowlistPath);
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("not_in_allowlist");
  });

  it("returns not_in_allowlist when path matches but hash is wrong", () => {
    const agentPath = "/project/.pi/agents/architect.md";
    const correctContent = "correct content";
    const correctHash = crypto.createHash("sha256").update(correctContent, "utf-8").digest("hex");

    const allowlist = {
      schema_version: 1,
      entries: [
        {
          path: agentPath,
          content_sha256: correctHash,
          reason: "Approved",
          reviewer: "reviewer@example.com",
          reviewed_at: "2026-05-21",
        },
      ],
    };
    fs.writeFileSync(allowlistPath, JSON.stringify(allowlist));

    // Use different content — hash will not match
    const result = isOverrideAllowed("architect", agentPath, "modified content", allowlistPath);
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("not_in_allowlist");
  });

  it("returns allowlist_missing when allowlist file contains invalid JSON", () => {
    fs.writeFileSync(allowlistPath, "not valid json{{{");
    const result = isOverrideAllowed("planner", "/some/path.md", "content", allowlistPath);
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("allowlist_missing");
  });

  it("returns allowlist_missing when allowlist file fails schema validation", () => {
    fs.writeFileSync(allowlistPath, JSON.stringify({ schema_version: 2, entries: [] }));
    const result = isOverrideAllowed("critic", "/some/path.md", "content", allowlistPath);
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("allowlist_missing");
  });
});
