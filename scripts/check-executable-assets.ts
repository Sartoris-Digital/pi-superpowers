#!/usr/bin/env tsx
/**
 * check-executable-assets.ts
 *
 * Walks the upstream mirror tree at a pinned SHA, classifies every file that
 * looks executable, hashes the content, and writes docs/executable-assets.json.
 *
 * Usage:
 *   npx tsx scripts/check-executable-assets.ts [--strict]
 *
 * Exit codes:
 *   0  All assets are either "trusted" or "pending-review" (informational)
 *   1  --strict flag is set AND at least one asset is still "pending-review"
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as childProcess from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const UPSTREAM_MIRROR = path.join(REPO_ROOT, ".upstream-mirror");
const UPSTREAM_SYNC_PATH = path.join(REPO_ROOT, ".upstream-sync.json");
const OUTPUT_PATH = path.join(REPO_ROOT, "docs", "executable-assets.json");

const EXECUTABLE_EXTENSIONS = new Set([
  ".sh", ".cmd", ".cjs", ".js", ".mjs", ".bash", ".zsh", ".ps1",
]);

// ── Types ──────────────────────────────────────────────────────────────────

export interface AssetEntry {
  path: string;
  git_mode: string;
  sha256: string;
  trigger: "shebang" | "extension" | "mode_bits";
  status: "trusted" | "pending-review";
}

export interface ExecutableAssetsReport {
  scanned_at: string;
  upstream_sha: string;
  assets: AssetEntry[];
}

interface TrustedAssetRecord {
  sha256: string;
  reviewer?: string;
  reviewed_at?: string;
}

// ── Classifier (exported for tests) ───────────────────────────────────────

/**
 * Classify a single file.  Returns the trigger string if this file is an
 * executable asset, or null if it is a plain file.
 *
 * @param gitMode  The mode column from `git ls-tree` output (e.g. "100755")
 * @param filePath Repo-relative path (used for extension check)
 * @param firstLine The first line of file content (used for shebang check)
 */
export function classifyExecutableAsset(
  gitMode: string,
  filePath: string,
  firstLine: string,
): "shebang" | "extension" | "mode_bits" | null {
  // Priority order: shebang > extension > mode_bits
  if (firstLine.startsWith("#!")) {
    return "shebang";
  }
  const ext = path.extname(filePath).toLowerCase();
  if (EXECUTABLE_EXTENSIONS.has(ext)) {
    return "extension";
  }
  if (gitMode === "100755") {
    return "mode_bits";
  }
  return null;
}

// ── Git helpers ────────────────────────────────────────────────────────────

function runGit(args: string[]): string {
  const result = childProcess.spawnSync("git", ["-C", UPSTREAM_MIRROR, ...args], {
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024, // 64 MiB — enough for a full ls-tree
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (exit ${result.status}): ${result.stderr}`,
    );
  }
  return result.stdout;
}

function getFileContent(sha: string, filePath: string): Buffer {
  const result = childProcess.spawnSync(
    "git",
    ["-C", UPSTREAM_MIRROR, "show", `${sha}:${filePath}`],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    throw new Error(`git show ${sha}:${filePath} failed: ${result.stderr?.toString()}`);
  }
  return result.stdout;
}

// ── Core scan ──────────────────────────────────────────────────────────────

export async function scanExecutableAssets(
  upstreamSha: string,
  trustedAssets: Record<string, TrustedAssetRecord>,
): Promise<AssetEntry[]> {
  const lsOutput = runGit(["ls-tree", "-r", upstreamSha]);
  const lines = lsOutput.split("\n").filter((l) => l.trim() !== "");

  const assets: AssetEntry[] = [];

  for (const line of lines) {
    // Format: <mode> SP <type> SP <object> TAB <file>
    const tabIdx = line.indexOf("\t");
    if (tabIdx === -1) continue;

    const meta = line.slice(0, tabIdx).trim().split(/\s+/);
    const filePath = line.slice(tabIdx + 1);

    if (meta.length < 3) continue;
    const gitMode = meta[0];
    const objectType = meta[1];

    // Only process blobs (regular files), skip trees/commits (submodules)
    if (objectType !== "blob") continue;

    // Fetch content to check shebang
    let content: Buffer;
    try {
      content = getFileContent(upstreamSha, filePath);
    } catch {
      // If we can't read a file, skip it
      continue;
    }

    const firstLine = content.slice(0, 512).toString("utf-8").split("\n")[0] ?? "";
    const trigger = classifyExecutableAsset(gitMode, filePath, firstLine);

    if (trigger === null) continue;

    const sha256 = crypto.createHash("sha256").update(content).digest("hex");

    // Check trust status
    const trustedEntry = trustedAssets[filePath];
    const isTrusted =
      trustedEntry !== undefined && trustedEntry.sha256 === sha256;

    assets.push({
      path: filePath,
      git_mode: gitMode,
      sha256,
      trigger,
      status: isTrusted ? "trusted" : "pending-review",
    });
  }

  return assets;
}

// ── Summary table ──────────────────────────────────────────────────────────

function printSummary(assets: AssetEntry[]): void {
  const byStatus: Record<string, number> = {};
  const byTrigger: Record<string, number> = {};

  for (const a of assets) {
    byStatus[a.status] = (byStatus[a.status] ?? 0) + 1;
    byTrigger[a.trigger] = (byTrigger[a.trigger] ?? 0) + 1;
  }

  console.log("\n=== Executable Asset Scan Summary ===");
  console.log(`Total executable assets: ${assets.length}`);
  console.log("\nBy status:");
  for (const [status, count] of Object.entries(byStatus)) {
    console.log(`  ${status}: ${count}`);
  }
  console.log("\nBy trigger:");
  for (const [trigger, count] of Object.entries(byTrigger)) {
    console.log(`  ${trigger}: ${count}`);
  }

  const pending = assets.filter((a) => a.status === "pending-review");
  if (pending.length > 0) {
    console.log(`\nTop pending-review assets (${pending.length} total):`);
    pending.slice(0, 10).forEach((a) => {
      console.log(`  [${a.trigger}] ${a.path}`);
    });
  }
  console.log("");
}

// ── Main ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const strict = process.argv.includes("--strict");

  // Read upstream SHA from .upstream-sync.json
  let upstreamSha: string;
  let trustedAssets: Record<string, TrustedAssetRecord> = {};
  try {
    const syncData = JSON.parse(fs.readFileSync(UPSTREAM_SYNC_PATH, "utf-8"));
    upstreamSha = syncData.head_sha as string;
    trustedAssets = (syncData.trusted_assets ?? {}) as Record<string, TrustedAssetRecord>;
  } catch (err) {
    console.error(`Failed to read .upstream-sync.json: ${err}`);
    process.exit(1);
  }

  if (!upstreamSha) {
    console.error(".upstream-sync.json#head_sha is missing");
    process.exit(1);
  }

  console.log(`Scanning upstream tree at ${upstreamSha} ...`);

  let assets: AssetEntry[];
  try {
    assets = await scanExecutableAssets(upstreamSha, trustedAssets);
  } catch (err) {
    console.error(`Scan failed: ${err}`);
    process.exit(1);
  }

  const report: ExecutableAssetsReport = {
    scanned_at: new Date().toISOString(),
    upstream_sha: upstreamSha,
    assets,
  };

  // Ensure docs/ exists
  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(report, null, 2) + "\n");
  console.log(`Written: ${path.relative(REPO_ROOT, OUTPUT_PATH)}`);

  printSummary(assets);

  if (strict) {
    const pendingCount = assets.filter((a) => a.status === "pending-review").length;
    if (pendingCount > 0) {
      console.error(
        `--strict: ${pendingCount} executable asset(s) are pending review. ` +
          `Add SHA-256 entries to .upstream-sync.json#trusted_assets to clear them.`,
      );
      process.exit(1);
    }
  }
}

// Only run main when executed directly (not when imported by tests)
const isMain =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith("check-executable-assets.ts") ||
    process.argv[1].endsWith("check-executable-assets.js"));

if (isMain) {
  main();
}
