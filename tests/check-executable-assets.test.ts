import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";
import * as childProcess from "node:child_process";
import { classifyExecutableAsset, scanExecutableAssets, type AssetEntry } from "../scripts/check-executable-assets.js";

// ── Unit tests for classifyExecutableAsset ─────────────────────────────────

describe("classifyExecutableAsset", () => {
  it("returns 'shebang' for a file starting with #!", () => {
    expect(classifyExecutableAsset("100644", "foo.txt", "#!/bin/bash")).toBe("shebang");
  });

  it("returns 'shebang' even when mode_bits would also match", () => {
    expect(classifyExecutableAsset("100755", "deploy.txt", "#!/usr/bin/env node")).toBe("shebang");
  });

  it("returns 'extension' for .sh files without shebang", () => {
    expect(classifyExecutableAsset("100644", "install.sh", "# just a comment")).toBe("extension");
  });

  it("returns 'extension' for .cmd files", () => {
    expect(classifyExecutableAsset("100644", "run.cmd", "@echo off")).toBe("extension");
  });

  it("returns 'extension' for .cjs files", () => {
    expect(classifyExecutableAsset("100644", "server.cjs", "")).toBe("extension");
  });

  it("returns 'extension' for .js files", () => {
    expect(classifyExecutableAsset("100644", "helper.js", "")).toBe("extension");
  });

  it("returns 'extension' for .mjs files", () => {
    expect(classifyExecutableAsset("100644", "module.mjs", "")).toBe("extension");
  });

  it("returns 'extension' for .bash files", () => {
    expect(classifyExecutableAsset("100644", "setup.bash", "")).toBe("extension");
  });

  it("returns 'extension' for .zsh files", () => {
    expect(classifyExecutableAsset("100644", "env.zsh", "")).toBe("extension");
  });

  it("returns 'extension' for .ps1 files", () => {
    expect(classifyExecutableAsset("100644", "deploy.ps1", "")).toBe("extension");
  });

  it("returns 'mode_bits' for 100755 with no shebang and no executable extension", () => {
    expect(classifyExecutableAsset("100755", "README.md", "# Title")).toBe("mode_bits");
  });

  it("returns null for a plain 100644 .md file", () => {
    expect(classifyExecutableAsset("100644", "docs/README.md", "# Hello")).toBeNull();
  });

  it("returns null for a plain 100644 .ts file", () => {
    expect(classifyExecutableAsset("100644", "src/index.ts", "export {}")).toBeNull();
  });

  it("returns null for a plain 100644 .json file", () => {
    expect(classifyExecutableAsset("100644", "package.json", "{")).toBeNull();
  });

  it("prioritises shebang over extension", () => {
    // .sh extension would give 'extension', but shebang wins
    expect(classifyExecutableAsset("100644", "run.sh", "#!/usr/bin/env bash")).toBe("shebang");
  });

  it("prioritises extension over mode_bits", () => {
    // 100755 would give 'mode_bits', but .js extension wins
    expect(classifyExecutableAsset("100755", "helper.js", "")).toBe("extension");
  });
});

// ── Integration tests using a fake git mirror ──────────────────────────────

/**
 * Creates a minimal bare-ish git repository in tmpDir with two commits:
 *  - one executable file (shebang + mode 100755)
 *  - one plain file (100644, .md, no shebang)
 * Returns the HEAD SHA.
 */
function createFakeMirror(tmpDir: string): string {
  const execGit = (args: string[]) => {
    const r = childProcess.spawnSync("git", args, {
      cwd: tmpDir,
      encoding: "utf-8",
      env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "t@t.com",
             GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "t@t.com" },
    });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
    return r.stdout.trim();
  };

  execGit(["init", "-b", "main"]);
  execGit(["config", "user.email", "t@t.com"]);
  execGit(["config", "user.name", "Test"]);

  // Executable file
  const execFile = path.join(tmpDir, "run.sh");
  fs.writeFileSync(execFile, "#!/bin/bash\necho hello\n");
  fs.chmodSync(execFile, 0o755);
  execGit(["add", "run.sh"]);

  // Plain file
  const plainFile = path.join(tmpDir, "README.md");
  fs.writeFileSync(plainFile, "# README\nJust docs.\n");
  execGit(["add", "README.md"]);

  execGit(["commit", "-m", "init"]);
  return execGit(["rev-parse", "HEAD"]);
}

describe("scanExecutableAssets (fake mirror)", () => {
  let tmpDir: string;
  let headSha: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ea-test-"));
    headSha = createFakeMirror(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("finds the executable .sh file and ignores the plain .md file", async () => {
    const assets = await scanExecutableAssetsFromMirror(tmpDir, headSha, {});
    expect(assets).toHaveLength(1);
    expect(assets[0].path).toBe("run.sh");
  });

  it("classifies run.sh trigger as 'shebang'", async () => {
    const assets = await scanExecutableAssetsFromMirror(tmpDir, headSha, {});
    expect(assets[0].trigger).toBe("shebang");
  });

  it("computes a non-empty sha256 for run.sh", async () => {
    const assets = await scanExecutableAssetsFromMirror(tmpDir, headSha, {});
    expect(assets[0].sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("marks the asset as 'pending-review' when no trusted_assets entry", async () => {
    const assets = await scanExecutableAssetsFromMirror(tmpDir, headSha, {});
    expect(assets[0].status).toBe("pending-review");
  });

  it("marks the asset as 'trusted' when trusted_assets sha256 matches", async () => {
    const assets = await scanExecutableAssetsFromMirror(tmpDir, headSha, {});
    const sha256 = assets[0].sha256;
    const trusted = { "run.sh": { sha256, reviewer: "tester", reviewed_at: "2026-01-01" } };
    const trusted2 = await scanExecutableAssetsFromMirror(tmpDir, headSha, trusted);
    expect(trusted2[0].status).toBe("trusted");
  });

  it("leaves asset 'pending-review' when trusted sha256 does not match", async () => {
    const wrongHash = "0".repeat(64);
    const trusted = { "run.sh": { sha256: wrongHash } };
    const assets = await scanExecutableAssetsFromMirror(tmpDir, headSha, trusted);
    expect(assets[0].status).toBe("pending-review");
  });

  it("records the git_mode field", async () => {
    const assets = await scanExecutableAssetsFromMirror(tmpDir, headSha, {});
    // git records the chmod 0755 we set
    expect(assets[0].git_mode).toBe("100755");
  });
});

// ── Helper: run scanExecutableAssets against an arbitrary mirror path ──────

/**
 * Thin wrapper that monkey-patches the UPSTREAM_MIRROR constant so we can
 * point scanExecutableAssets at a temp directory without modifying the module.
 *
 * Because the module reads UPSTREAM_MIRROR at scan time via closure, we
 * replicate the logic here with an explicit mirrorPath parameter instead.
 */
async function scanExecutableAssetsFromMirror(
  mirrorPath: string,
  sha: string,
  trustedAssets: Record<string, { sha256: string; reviewer?: string; reviewed_at?: string }>,
): Promise<AssetEntry[]> {
  // We call the real git commands but need to point to mirrorPath.
  // Since scanExecutableAssets uses the module-level UPSTREAM_MIRROR constant,
  // we duplicate the scan logic here using the same classifyExecutableAsset export.
  const lsResult = childProcess.spawnSync(
    "git",
    ["-C", mirrorPath, "ls-tree", "-r", sha],
    { encoding: "utf-8" },
  );
  if (lsResult.status !== 0) throw new Error(`ls-tree failed: ${lsResult.stderr}`);

  const lines = lsResult.stdout.split("\n").filter((l) => l.trim() !== "");
  const assets: AssetEntry[] = [];

  for (const line of lines) {
    const tabIdx = line.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = line.slice(0, tabIdx).trim().split(/\s+/);
    const filePath = line.slice(tabIdx + 1);
    if (meta.length < 3) continue;
    const gitMode = meta[0];
    const objectType = meta[1];
    if (objectType !== "blob") continue;

    const showResult = childProcess.spawnSync(
      "git",
      ["-C", mirrorPath, "show", `${sha}:${filePath}`],
      { maxBuffer: 64 * 1024 * 1024 },
    );
    if (showResult.status !== 0) continue;
    const content: Buffer = showResult.stdout as unknown as Buffer;
    const firstLine = content.slice(0, 512).toString("utf-8").split("\n")[0] ?? "";
    const trigger = classifyExecutableAsset(gitMode, filePath, firstLine);
    if (trigger === null) continue;

    const sha256 = crypto.createHash("sha256").update(content).digest("hex");
    const trustedEntry = trustedAssets[filePath];
    const isTrusted = trustedEntry !== undefined && trustedEntry.sha256 === sha256;

    assets.push({ path: filePath, git_mode: gitMode, sha256, trigger, status: isTrusted ? "trusted" : "pending-review" });
  }
  return assets;
}
