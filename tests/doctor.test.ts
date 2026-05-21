import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";
import {
  auditConfigs,
  applyFix,
  restoreBackup,
  resolveRoots,
  type Roots,
  type BackupManifest,
} from "../scripts/doctor.js";

// ---------------------------------------------------------------------------
// Test fixture helpers
// ---------------------------------------------------------------------------

interface Fixture {
  cwd: string;
  home: string;
  roots: Roots;
  cleanup: () => void;
}

function mkFixture(): Fixture {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-cwd-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-home-"));
  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  fs.mkdirSync(path.join(home, ".pi"), { recursive: true });
  const roots = resolveRoots(cwd, home);
  return {
    cwd,
    home,
    roots,
    cleanup: () => {
      fs.rmSync(cwd, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

function writeJson(filePath: string, obj: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + "\n");
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function sha256OfFile(p: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

// ---------------------------------------------------------------------------
// auditConfigs
// ---------------------------------------------------------------------------

describe("auditConfigs", () => {
  let fx: Fixture;
  beforeEach(() => { fx = mkFixture(); });
  afterEach(() => fx.cleanup());

  it("detects a literal Claude SKU in .pi/superpowers.json#models", () => {
    writeJson(path.join(fx.roots.projectPiDir, "superpowers.json"), {
      models: {
        fast: "claude-haiku-4-5",
        standard: "claude-sonnet-4-6",
        reasoning: "claude-opus-4-6",
      },
    });
    const report = auditConfigs(fx.roots);
    const p2 = report.findings.filter((f) => f.severity === "P2");
    expect(p2.length).toBeGreaterThanOrEqual(3);
    expect(p2.every((f) => f.kind === "literal-claude-sku-in-models")).toBe(true);
    expect(report.summary.P2).toBeGreaterThanOrEqual(3);
  });

  it("detects schema-violating frontmatter (tools: Read, Bash)", () => {
    const agentPath = path.join(fx.roots.projectPiDir, "agents", "worker.md");
    writeFile(agentPath, "---\nname: worker\ndescription: A worker\ntools: [Read, Bash]\n---\nBody here.\n");
    const report = auditConfigs(fx.roots);
    const p0 = report.findings.filter((f) => f.severity === "P0");
    expect(p0.length).toBeGreaterThan(0);
    expect(p0[0].kind).toBe("frontmatter-schema-violation");
    expect(p0[0].file).toBe(agentPath);
  });

  it("detects schema-violating frontmatter (unknown field mcpServer)", () => {
    const agentPath = path.join(fx.roots.projectPiDir, "agents", "rogue.md");
    writeFile(agentPath, "---\nname: rogue\ndescription: bad\nmcpServer: some-server\n---\nBody.\n");
    const report = auditConfigs(fx.roots);
    expect(report.findings.some((f) => f.severity === "P0" && f.kind === "frontmatter-schema-violation")).toBe(true);
  });

  it("detects unallowlisted protected-agent override (P1)", () => {
    const agentPath = path.join(fx.roots.projectPiDir, "agents", "code-reviewer.md");
    writeFile(agentPath, "---\nname: code-reviewer\ndescription: Reviews code\n---\nReview body.\n");
    // No allowlist file present → allowlist_missing
    const report = auditConfigs(fx.roots);
    const p1 = report.findings.filter((f) => f.severity === "P1");
    expect(p1.length).toBe(1);
    expect(p1[0].kind).toBe("protected-agent-unallowlisted-override");
    expect(report.summary.P1).toBe(1);
  });

  it("does NOT flag protected agent when its hash is in the allowlist", () => {
    const agentPath = path.join(fx.roots.projectPiDir, "agents", "code-reviewer.md");
    const content = "---\nname: code-reviewer\ndescription: Reviews code\n---\nReview body.\n";
    writeFile(agentPath, content);
    const allow = {
      schema_version: 1,
      entries: [
        {
          path: agentPath,
          content_sha256: crypto.createHash("sha256").update(content, "utf-8").digest("hex"),
          reason: "Approved custom reviewer",
          reviewer: "nick@example.com",
          reviewed_at: "2026-05-21",
        },
      ],
    };
    writeJson(fx.roots.allowlistPath, allow);
    const report = auditConfigs(fx.roots);
    expect(report.findings.filter((f) => f.severity === "P1")).toEqual([]);
  });

  it("detects deprecated keys in .pi/code-review.json (P3)", () => {
    writeJson(path.join(fx.roots.projectPiDir, "code-review.json"), {
      models: { fast: "claude-haiku-4-5", standard: "claude-sonnet-4-6", reasoning: "claude-opus-4-6" },
      routing: { enabled: true, defaultTier: "standard", agentTierOverrides: {} },
    });
    const report = auditConfigs(fx.roots);
    const p3 = report.findings.filter((f) => f.severity === "P3");
    expect(p3.length).toBeGreaterThanOrEqual(2);
    expect(p3.every((f) => f.kind === "deprecated-code-review-key")).toBe(true);
  });

  it("detects literal Claude SKU in agent frontmatter (P2)", () => {
    writeJson(path.join(fx.roots.projectPiDir, "superpowers.json"), {
      models: { fast: "claude-haiku-4-5", standard: "claude-sonnet-4-6", reasoning: "claude-opus-4-6" },
    });
    const agentPath = path.join(fx.roots.projectPiDir, "agents", "writer.md");
    writeFile(agentPath, "---\nname: writer\ndescription: writes things\nmodel: claude-haiku-4-5\n---\nBody.\n");
    const report = auditConfigs(fx.roots);
    const p2 = report.findings.filter((f) => f.kind === "literal-claude-sku-in-frontmatter");
    expect(p2.length).toBe(1);
    expect(p2[0].severity).toBe("P2");
  });
});

// ---------------------------------------------------------------------------
// applyFix
// ---------------------------------------------------------------------------

describe("applyFix", () => {
  let fx: Fixture;
  beforeEach(() => { fx = mkFixture(); });
  afterEach(() => fx.cleanup());

  it("rewrites literal Claude SKUs in .pi/superpowers.json and leaves backup + manifest + legacy/", () => {
    const target = path.join(fx.roots.projectPiDir, "superpowers.json");
    writeJson(target, {
      models: {
        fast: "claude-haiku-4-5",
        standard: "claude-sonnet-4-6",
        reasoning: "claude-opus-4-6",
      },
    });
    const originalContent = fs.readFileSync(target, "utf-8");

    const result = applyFix(fx.roots);
    expect(result.applied.length).toBe(1);
    expect(result.applied[0].scope).toBe("project");

    // Target rewritten
    const newContent = fs.readFileSync(target, "utf-8");
    expect(newContent).not.toBe(originalContent);
    expect(newContent).toContain("tier:fast");
    expect(newContent).toContain("tier:standard");
    expect(newContent).toContain("tier:reasoning");
    expect(newContent).not.toContain("claude-haiku-4-5");

    // Backup directory under project scope
    const backupDir = result.backupDirs.find((b) => b.scope === "project")!;
    expect(backupDir).toBeDefined();
    expect(backupDir.dir.startsWith(fx.roots.projectBackupRoot + path.sep)).toBe(true);

    // Manifest present + well-formed
    const manifest = JSON.parse(fs.readFileSync(backupDir.manifestPath, "utf-8")) as BackupManifest;
    expect(manifest.scope).toBe("project");
    expect(manifest.root).toBe(fx.cwd);
    expect(manifest.ts).toBe(result.ts);
    expect(manifest.doctor_version).toBeTruthy();
    expect(manifest.files.length).toBe(1);
    expect(manifest.files[0].relative_path).toBe(path.join(".pi", "superpowers.json"));
    expect(manifest.files[0].scope).toBe("project");

    // Backup file content == original
    const backupFile = path.join(backupDir.dir, manifest.files[0].relative_path);
    expect(fs.readFileSync(backupFile, "utf-8")).toBe(originalContent);
    expect(sha256OfFile(backupFile)).toBe(manifest.files[0].original_sha256);

    // legacy/ subdir contains v2-shaped equivalent
    const legacyFile = path.join(backupDir.dir, "legacy", manifest.files[0].relative_path);
    expect(fs.existsSync(legacyFile)).toBe(true);
    expect(fs.readFileSync(legacyFile, "utf-8")).toContain("claude-haiku-4-5");
  });

  it("rewrites literal Claude SKU in agent frontmatter to tier alias", () => {
    writeJson(path.join(fx.roots.projectPiDir, "superpowers.json"), {
      models: { fast: "claude-haiku-4-5", standard: "claude-sonnet-4-6", reasoning: "claude-opus-4-6" },
    });
    const agentPath = path.join(fx.roots.projectPiDir, "agents", "writer.md");
    writeFile(agentPath, "---\nname: writer\ndescription: writes things\nmodel: claude-haiku-4-5\n---\nBody content.\n");

    const result = applyFix(fx.roots);
    const writerRewrite = result.applied.find((r) => r.filePath === agentPath);
    expect(writerRewrite).toBeDefined();

    const newContent = fs.readFileSync(agentPath, "utf-8");
    expect(newContent).toContain("tier: fast");
    expect(newContent).not.toContain("claude-haiku-4-5");
    expect(newContent).toContain("Body content.");
  });

  it("refuses to fix P1 protected-agent overrides (returns them in `skipped`)", () => {
    const agentPath = path.join(fx.roots.projectPiDir, "agents", "code-reviewer.md");
    writeFile(agentPath, "---\nname: code-reviewer\ndescription: Reviews\n---\nBody.\n");
    const result = applyFix(fx.roots);
    expect(result.skipped.length).toBe(1);
    expect(result.skipped[0].kind).toBe("protected-agent-unallowlisted-override");
    // File unchanged
    expect(fs.readFileSync(agentPath, "utf-8")).toContain("name: code-reviewer");
  });
});

// ---------------------------------------------------------------------------
// restoreBackup
// ---------------------------------------------------------------------------

describe("restoreBackup", () => {
  let fx: Fixture;
  beforeEach(() => { fx = mkFixture(); });
  afterEach(() => fx.cleanup());

  it("--restore latest --scope project reverts the --fix cleanly with SHA-256 verification", () => {
    const target = path.join(fx.roots.projectPiDir, "superpowers.json");
    writeJson(target, {
      models: { fast: "claude-haiku-4-5", standard: "claude-sonnet-4-6", reasoning: "claude-opus-4-6" },
    });
    const originalContent = fs.readFileSync(target, "utf-8");

    const fixResult = applyFix(fx.roots);
    expect(fs.readFileSync(target, "utf-8")).not.toBe(originalContent);

    const result = restoreBackup(fx.roots, { ts: "latest", scope: "project" });
    expect(result.restored.length).toBe(1);
    expect(result.restored[0].scope).toBe("project");

    const restored = fs.readFileSync(target, "utf-8");
    expect(restored).toBe(originalContent);

    // SHA-256 of restored file matches manifest's original_sha256
    const manifest = JSON.parse(fs.readFileSync(fixResult.backupDirs[0].manifestPath, "utf-8")) as BackupManifest;
    expect(sha256OfFile(target)).toBe(manifest.files[0].original_sha256);
  });

  it("refuses to restore if any backup file has been tampered with (SHA mismatch)", () => {
    const target = path.join(fx.roots.projectPiDir, "superpowers.json");
    writeJson(target, {
      models: { fast: "claude-haiku-4-5", standard: "claude-sonnet-4-6", reasoning: "claude-opus-4-6" },
    });
    const fixResult = applyFix(fx.roots);
    const backupDir = fixResult.backupDirs[0].dir;
    const backupFile = path.join(backupDir, ".pi", "superpowers.json");

    // Tamper with the backup file
    fs.writeFileSync(backupFile, "tampered\n");

    expect(() => restoreBackup(fx.roots, { ts: "latest", scope: "project" })).toThrow(/SHA-256 mismatch/);

    // Target file remains in its post-fix state — no partial restore.
    expect(fs.readFileSync(target, "utf-8")).toContain("tier:fast");
  });

  it("places project-scope backups under <cwd>/.pi/.superpowers-backup/", () => {
    writeJson(path.join(fx.roots.projectPiDir, "superpowers.json"), {
      models: { fast: "claude-haiku-4-5", standard: "claude-sonnet-4-6", reasoning: "claude-opus-4-6" },
    });
    const result = applyFix(fx.roots);
    expect(result.backupDirs[0].dir.startsWith(path.join(fx.cwd, ".pi", ".superpowers-backup") + path.sep)).toBe(true);
  });

  it("places user-scope backups under ~/.pi/.superpowers-backup/", () => {
    // User-scope agent file with a literal Claude SKU
    writeJson(path.join(fx.roots.projectPiDir, "superpowers.json"), {
      models: { fast: "claude-haiku-4-5", standard: "claude-sonnet-4-6", reasoning: "claude-opus-4-6" },
    });
    const userAgentDir = path.join(fx.home, ".pi", "agent", "agents");
    const userAgent = path.join(userAgentDir, "explorer.md");
    writeFile(userAgent, "---\nname: explorer\ndescription: explores\nmodel: claude-sonnet-4-6\n---\nBody.\n");

    const result = applyFix(fx.roots);
    const userBackup = result.backupDirs.find((b) => b.scope === "user");
    expect(userBackup).toBeDefined();
    expect(userBackup!.dir.startsWith(path.join(fx.home, ".pi", ".superpowers-backup") + path.sep)).toBe(true);

    // Confirm the user-scope rewrite happened
    expect(fs.readFileSync(userAgent, "utf-8")).toContain("tier: standard");
  });

  it("restores user-scope files cleanly even after the project directory has been deleted", () => {
    // Seed both project (for the models lookup) and user-scope agent
    writeJson(path.join(fx.roots.projectPiDir, "superpowers.json"), {
      models: { fast: "claude-haiku-4-5", standard: "claude-sonnet-4-6", reasoning: "claude-opus-4-6" },
    });
    const userAgent = path.join(fx.home, ".pi", "agent", "agents", "writer.md");
    writeFile(userAgent, "---\nname: writer\ndescription: writes\nmodel: claude-haiku-4-5\n---\nBody.\n");
    const userOriginal = fs.readFileSync(userAgent, "utf-8");

    applyFix(fx.roots);
    expect(fs.readFileSync(userAgent, "utf-8")).not.toBe(userOriginal);

    // Delete project directory entirely
    fs.rmSync(fx.cwd, { recursive: true, force: true });

    // Build new roots: cwd is some other empty dir, home is unchanged
    const newCwd = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-cwd-after-delete-"));
    const newRoots = resolveRoots(newCwd, fx.home);

    // user-scope restore should still succeed
    const result = restoreBackup(newRoots, { ts: "latest", scope: "user" });
    expect(result.restored.length).toBe(1);
    expect(result.restored[0].scope).toBe("user");
    expect(fs.readFileSync(userAgent, "utf-8")).toBe(userOriginal);

    fs.rmSync(newCwd, { recursive: true, force: true });
  });

  it("--restore latest --scope both restores files from both scopes", () => {
    writeJson(path.join(fx.roots.projectPiDir, "superpowers.json"), {
      models: { fast: "claude-haiku-4-5", standard: "claude-sonnet-4-6", reasoning: "claude-opus-4-6" },
    });
    const userAgent = path.join(fx.home, ".pi", "agent", "agents", "writer.md");
    writeFile(userAgent, "---\nname: writer\ndescription: writes\nmodel: claude-haiku-4-5\n---\nBody.\n");
    const projectOriginal = fs.readFileSync(path.join(fx.roots.projectPiDir, "superpowers.json"), "utf-8");
    const userOriginal = fs.readFileSync(userAgent, "utf-8");

    applyFix(fx.roots);
    const result = restoreBackup(fx.roots, { ts: "latest", scope: "both" });
    expect(result.restored.length).toBe(2);
    expect(new Set(result.restored.map((r) => r.scope))).toEqual(new Set(["project", "user"]));
    expect(fs.readFileSync(path.join(fx.roots.projectPiDir, "superpowers.json"), "utf-8")).toBe(projectOriginal);
    expect(fs.readFileSync(userAgent, "utf-8")).toBe(userOriginal);
  });

  it("hard-errors on scope mismatch in a manifest entry", () => {
    // Build a backup dir with a deliberately corrupted manifest.
    writeJson(path.join(fx.roots.projectPiDir, "superpowers.json"), {
      models: { fast: "claude-haiku-4-5", standard: "claude-sonnet-4-6", reasoning: "claude-opus-4-6" },
    });
    const fixResult = applyFix(fx.roots);
    const manifestPath = fixResult.backupDirs[0].manifestPath;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as BackupManifest;
    manifest.files[0].scope = "user"; // wrong scope in entry
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    expect(() => restoreBackup(fx.roots, { ts: "latest", scope: "project" })).toThrow(/scope mismatch/);
  });
});
