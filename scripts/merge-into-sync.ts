#!/usr/bin/env node
/**
 * Merges executor outputs into .upstream-sync.json.
 *
 * Inputs:
 *   - docs/upstream-diff.json (from scripts/generate-diff-matrix.ts)
 *   - docs/executable-assets.json (from scripts/check-executable-assets.ts)
 *
 * Outputs:
 *   - .upstream-sync.json with #skills and #trusted_assets populated.
 *
 * Atomic write: writes to .upstream-sync.json.tmp then renames over the
 * original. POSIX rename(2) is atomic within a filesystem.
 *
 * Per PLAN step 1a + 8a. Lightweight skeleton — schema validation and
 * flock-based concurrency control are Phase 6 work and live in
 * scripts/sync-helper.ts (planned).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const syncPath = path.join(repoRoot, ".upstream-sync.json");
const diffPath = path.join(repoRoot, "docs", "upstream-diff.json");
const assetsPath = path.join(repoRoot, "docs", "executable-assets.json");

function readJsonIfExists(p: string): unknown | null {
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, "utf-8"));
}

function atomicWriteJson(target: string, value: unknown): void {
  const tmp = `${target}.tmp.${process.pid}`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, JSON.stringify(value, null, 2) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, target);
}

export interface SyncFile {
  schema_version: number;
  skills: Record<string, unknown>;
  trusted_assets: Record<string, unknown>;
  [k: string]: unknown;
}

export interface DiffFile {
  generated_at: string;
  anchors?: unknown;
  files?: unknown[];
  skills_by_status?: Record<string, unknown>;
}

export interface AssetsFile {
  scanned_at: string;
  upstream_sha: string;
  assets: Array<{
    path: string;
    git_mode?: string;
    sha256: string;
    trigger?: string;
    status?: string;
  }>;
}

export function isSyncFile(x: unknown): x is SyncFile {
  return (
    typeof x === "object" &&
    x !== null &&
    typeof (x as SyncFile).schema_version === "number"
  );
}

export function mergeDiffAndAssets(
  sync: SyncFile,
  diff: DiffFile | null,
  assets: AssetsFile | null,
): { merged: SyncFile; changed: boolean; summary: string[] } {
  const out: SyncFile = { ...sync, skills: { ...sync.skills }, trusted_assets: { ...sync.trusted_assets } };
  const summary: string[] = [];
  let changed = false;

  if (diff?.skills_by_status) {
    out.skills = diff.skills_by_status;
    changed = true;
    summary.push(`merged ${Object.keys(diff.skills_by_status).length} skill statuses`);
  }

  if (assets?.assets) {
    const trustedFromAssets: Record<string, unknown> = {};
    for (const asset of assets.assets) {
      trustedFromAssets[asset.path] = {
        sha256: asset.sha256,
        git_mode: asset.git_mode,
        trigger: asset.trigger,
        status: asset.status ?? "pending-review",
        upstream_sha: assets.upstream_sha,
        scanned_at: assets.scanned_at,
        reviewer: null,
        reviewed_at: null,
      };
    }
    for (const [p, entry] of Object.entries(sync.trusted_assets ?? {})) {
      const e = entry as { reviewer?: string | null };
      if (e?.reviewer) {
        trustedFromAssets[p] = entry;
      }
    }
    out.trusted_assets = trustedFromAssets;
    changed = true;
    summary.push(`merged ${assets.assets.length} executable assets (status=pending-review unless previously reviewed)`);
  }

  return { merged: out, changed, summary };
}

function main(): void {
  const sync = readJsonIfExists(syncPath);
  if (!isSyncFile(sync)) {
    throw new Error(`.upstream-sync.json missing or malformed at ${syncPath}`);
  }

  const diff = readJsonIfExists(diffPath) as DiffFile | null;
  const assets = readJsonIfExists(assetsPath) as AssetsFile | null;

  let changed = false;

  if (diff?.skills_by_status) {
    sync.skills = diff.skills_by_status;
    changed = true;
    console.log(`merged ${Object.keys(diff.skills_by_status).length} skill statuses from ${path.relative(repoRoot, diffPath)}`);
  } else {
    console.log(`no diff matrix output found at ${path.relative(repoRoot, diffPath)} (skipped skills merge)`);
  }

  if (assets?.assets) {
    const trustedFromAssets: Record<string, unknown> = {};
    for (const asset of assets.assets) {
      trustedFromAssets[asset.path] = {
        sha256: asset.sha256,
        git_mode: asset.git_mode,
        trigger: asset.trigger,
        status: asset.status ?? "pending-review",
        upstream_sha: assets.upstream_sha,
        scanned_at: assets.scanned_at,
        reviewer: null,
        reviewed_at: null,
      };
    }
    // Preserve any pre-existing trusted entries with non-null reviewer.
    for (const [p, entry] of Object.entries(sync.trusted_assets ?? {})) {
      const e = entry as { reviewer?: string | null };
      if (e?.reviewer) {
        trustedFromAssets[p] = entry;
      }
    }
    sync.trusted_assets = trustedFromAssets;
    changed = true;
    console.log(`merged ${assets.assets.length} executable assets from ${path.relative(repoRoot, assetsPath)} (status=pending-review unless previously reviewed)`);
  } else {
    console.log(`no executable-assets output found at ${path.relative(repoRoot, assetsPath)} (skipped trusted_assets merge)`);
  }

  if (changed) {
    atomicWriteJson(syncPath, sync);
    console.log(`wrote ${path.relative(repoRoot, syncPath)} atomically (tmp+fsync+rename)`);
  } else {
    console.log("nothing to merge");
  }
}

main();
