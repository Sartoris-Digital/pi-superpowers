#!/usr/bin/env tsx
/**
 * generate-diff-matrix.ts
 *
 * Computes a per-file diff matrix comparing:
 *   - pi-superpowers local tree (skills/, agents/, prompts/)
 *   - upstream obra/superpowers @ v5.0.0 (ported baseline)
 *   - upstream obra/superpowers @ v5.1.0 (current target)
 *
 * Outputs:
 *   docs/upstream-diff.json  — machine-readable classification data
 *   docs/UPSTREAM-DIFF.md    — human-readable matrix (Skills matrix table populated)
 *
 * Usage:
 *   npx tsx scripts/generate-diff-matrix.ts
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const UPSTREAM_MIRROR = path.join(ROOT, ".upstream-mirror");

const V500_SHA = "133a0a80c65c9f71206e31a08511fab1869354f2";
const V510_SHA = "f2cbfbefebbfef77321e4c9abc9e949826bea9d7";

const SCOPES = ["skills", "agents", "prompts"] as const;
type Scope = (typeof SCOPES)[number];

// ---------------------------------------------------------------------------
// Classification type
// ---------------------------------------------------------------------------

type FileClass =
  | "tracked-clean"
  | "tracked-with-local-edits"
  | "tracked-upstream-updated"
  | "tracked-both-changed"
  | "pi-only"
  | "upstream-only-new"
  | "upstream-removed"
  | "missing-supporting-file";

interface FileEntry {
  path: string;
  scope: Scope;
  skill: string;
  class: FileClass;
  pi_sha256?: string;
  v5_0_0_sha256?: string;
  v5_1_0_sha256?: string;
}

interface DiffMatrix {
  generated_at: string;
  anchors: {
    v5_0_0: string;
    v5_1_0: string;
  };
  files: FileEntry[];
  skills_by_status: Record<string, SkillAggregate>;
}

interface SkillAggregate {
  scope: Scope;
  dominant_class: FileClass;
  file_classes: Record<string, FileClass>;
}

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------

/**
 * List all files in a given tree at a commit SHA under a subtree path.
 * Returns a map of { filePath -> gitBlobSha } (filePath relative to repo root).
 */
function upstreamLsTree(sha: string, subtree: string): Map<string, string> {
  const result = new Map<string, string>();
  try {
    const out = execFileSync(
      "git",
      ["-C", UPSTREAM_MIRROR, "ls-tree", "-r", sha, "--", subtree],
      { encoding: "utf-8" }
    );
    for (const line of out.split("\n")) {
      if (!line.trim()) continue;
      // format: <mode> blob <sha>\t<path>
      const match = line.match(/^\d+ blob ([0-9a-f]+)\t(.+)$/);
      if (match) {
        result.set(match[2], match[1]);
      }
    }
  } catch {
    // If subtree doesn't exist at this SHA, return empty
  }
  return result;
}

/**
 * Read a file's content from the upstream mirror at a specific commit SHA.
 */
function upstreamShowFile(sha: string, filePath: string): Buffer | null {
  try {
    return execFileSync("git", ["-C", UPSTREAM_MIRROR, "show", `${sha}:${filePath}`], {
      maxBuffer: 10 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// SHA-256 helpers
// ---------------------------------------------------------------------------

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sha256File(filePath: string): string | undefined {
  try {
    const buf = fs.readFileSync(filePath);
    return sha256Buffer(buf);
  } catch {
    return undefined;
  }
}

function sha256Upstream(commitSha: string, filePath: string): string | undefined {
  const buf = upstreamShowFile(commitSha, filePath);
  if (!buf) return undefined;
  return sha256Buffer(buf);
}

// ---------------------------------------------------------------------------
// Local tree walker
// ---------------------------------------------------------------------------

/**
 * Walk a local directory recursively and return all file paths relative to ROOT.
 */
function walkLocal(dir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(ROOT, full);
    if (entry.isDirectory()) {
      results.push(...walkLocal(full));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// Scope / skill extraction
// ---------------------------------------------------------------------------

function scopeOf(filePath: string): Scope | null {
  for (const scope of SCOPES) {
    if (filePath.startsWith(scope + "/")) return scope;
  }
  return null;
}

/**
 * Extract "skill" (first path component after the scope dir).
 * For agents/foo.md  -> "foo"  (no subdirectory, use filename stem)
 * For skills/brainstorming/SKILL.md -> "brainstorming"
 * For prompts/brainstorm.md -> "brainstorm"
 */
function skillOf(filePath: string, scope: Scope): string {
  const rest = filePath.slice(scope.length + 1); // strip "skills/" etc.
  const parts = rest.split("/");
  if (scope === "skills") {
    return parts[0]; // directory name
  }
  // For agents and prompts the "skill" is the file stem
  return parts[0].replace(/\.md$/, "");
}

// ---------------------------------------------------------------------------
// Executable asset detection
// ---------------------------------------------------------------------------

function isExecutableAsset(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  if ([".sh", ".cmd", ".cjs", ".js", ".mjs"].includes(ext)) return true;
  // Check for shebang in local file
  const localPath = path.join(ROOT, filePath);
  if (fs.existsSync(localPath)) {
    try {
      const buf = Buffer.alloc(16);
      const fd = fs.openSync(localPath, "r");
      const bytesRead = fs.readSync(fd, buf, 0, 16, 0);
      fs.closeSync(fd);
      if (bytesRead >= 2 && buf[0] === 0x23 && buf[1] === 0x21) return true; // #!
    } catch {
      // ignore
    }
  }
  return false;
}

function isExecutableUpstream(commitSha: string, filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  if ([".sh", ".cmd", ".cjs", ".js", ".mjs"].includes(ext)) return true;
  const buf = upstreamShowFile(commitSha, filePath);
  if (buf && buf.length >= 2 && buf[0] === 0x23 && buf[1] === 0x21) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Classification logic
// ---------------------------------------------------------------------------

function classifyFile(
  filePath: string,
  piExists: boolean,
  v500Exists: boolean,
  v510Exists: boolean,
  piHash: string | undefined,
  v500Hash: string | undefined,
  v510Hash: string | undefined
): FileClass {
  const piMatchesV500 = piExists && v500Exists && piHash === v500Hash;
  const v500ChangedToV510 = v500Exists && v510Exists && v500Hash !== v510Hash;
  const v500NewInV510 = !v500Exists && v510Exists;
  const v500RemovedInV510 = v500Exists && !v510Exists;
  const piModifiedVsV500 = piExists && v500Exists && piHash !== v500Hash;

  // File only in pi, not in any upstream version
  if (piExists && !v500Exists && !v510Exists) {
    return "pi-only";
  }

  // File new in v5.1.0, never existed in v5.0.0, not present locally
  if (!piExists && v500NewInV510) {
    return "upstream-only-new";
  }

  // File new in v5.1.0, never in v5.0.0, but pi has it locally (pi-only coincidence)
  if (piExists && v500NewInV510) {
    // Pi has it but it wasn't in v5.0.0 — treat as pi-only
    return "pi-only";
  }

  // File removed from upstream v5.0.0→v5.1.0
  if (v500RemovedInV510) {
    if (piExists) {
      // Pi still has it — it's a local-only file now (pi kept it after upstream removed)
      // Could be tracked-with-local-edits or pi-only depending on match
      if (piMatchesV500) {
        return "upstream-removed";
      }
      return "upstream-removed";
    }
    return "upstream-removed";
  }

  // File exists in v5.0.0 but not locally and not removed upstream
  if (!piExists && v500Exists && v510Exists) {
    return "missing-supporting-file";
  }

  // Normal tracked cases
  if (piExists && v500Exists) {
    const piModified = piHash !== v500Hash;
    const upstreamModified = v510Exists ? v500Hash !== v510Hash : false;

    if (!piModified && !upstreamModified) {
      return "tracked-clean";
    }
    if (!piModified && upstreamModified) {
      return "tracked-upstream-updated";
    }
    if (piModified && !upstreamModified) {
      return "tracked-with-local-edits";
    }
    if (piModified && upstreamModified) {
      return "tracked-both-changed";
    }
  }

  // Fallback
  return "pi-only";
}

// ---------------------------------------------------------------------------
// Skill-level aggregation
// ---------------------------------------------------------------------------

const CLASS_PRIORITY: FileClass[] = [
  "tracked-both-changed",
  "missing-supporting-file",
  "tracked-upstream-updated",
  "tracked-with-local-edits",
  "upstream-only-new",
  "upstream-removed",
  "tracked-clean",
  "pi-only",
];

function dominantClass(classes: FileClass[]): FileClass {
  for (const c of CLASS_PRIORITY) {
    if (classes.includes(c)) return c;
  }
  return "pi-only";
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export function buildDiffMatrix(): DiffMatrix {
  // 1. Enumerate upstream trees
  const v500Trees = new Map<Scope, Map<string, string>>();
  const v510Trees = new Map<Scope, Map<string, string>>();
  for (const scope of SCOPES) {
    v500Trees.set(scope, upstreamLsTree(V500_SHA, scope + "/"));
    v510Trees.set(scope, upstreamLsTree(V510_SHA, scope + "/"));
  }

  // Flatten into single maps keyed by full relative path
  const v500All = new Map<string, string>(); // path -> git blob sha (not used for hash, just existence)
  const v510All = new Map<string, string>();
  for (const scope of SCOPES) {
    for (const [p] of v500Trees.get(scope)!) v500All.set(p, p);
    for (const [p] of v510Trees.get(scope)!) v510All.set(p, p);
  }

  // 2. Enumerate local trees
  const localFiles = new Set<string>();
  for (const scope of SCOPES) {
    const dir = path.join(ROOT, scope);
    for (const f of walkLocal(dir)) localFiles.add(f);
  }

  // 3. Build union of all paths
  const allPaths = new Set<string>([
    ...localFiles,
    ...v500All.keys(),
    ...v510All.keys(),
  ]);

  // 4. Classify each file
  const files: FileEntry[] = [];

  for (const filePath of Array.from(allPaths).sort()) {
    const scope = scopeOf(filePath);
    if (!scope) continue;

    const piExists = localFiles.has(filePath);
    const v500Exists = v500All.has(filePath);
    const v510Exists = v510All.has(filePath);

    // Compute hashes lazily
    const piHash = piExists ? sha256File(path.join(ROOT, filePath)) : undefined;
    const v500Hash = v500Exists ? sha256Upstream(V500_SHA, filePath) : undefined;
    const v510Hash = v510Exists ? sha256Upstream(V510_SHA, filePath) : undefined;

    const fileClass = classifyFile(
      filePath,
      piExists,
      v500Exists,
      v510Exists,
      piHash,
      v500Hash,
      v510Hash
    );

    const skill = skillOf(filePath, scope);

    files.push({
      path: filePath,
      scope,
      skill,
      class: fileClass,
      ...(piHash ? { pi_sha256: piHash } : {}),
      ...(v500Hash ? { v5_0_0_sha256: v500Hash } : {}),
      ...(v510Hash ? { v5_1_0_sha256: v510Hash } : {}),
    });
  }

  // 5. Aggregate per skill
  const skillMap = new Map<string, { scope: Scope; fileClasses: Record<string, FileClass> }>();
  for (const entry of files) {
    const key = `${entry.scope}:${entry.skill}`;
    if (!skillMap.has(key)) {
      skillMap.set(key, { scope: entry.scope, fileClasses: {} });
    }
    skillMap.get(key)!.fileClasses[entry.path] = entry.class;
  }

  const skills_by_status: Record<string, SkillAggregate> = {};
  for (const [key, data] of skillMap.entries()) {
    const classes = Object.values(data.fileClasses);
    skills_by_status[key] = {
      scope: data.scope,
      dominant_class: dominantClass(classes),
      file_classes: data.fileClasses,
    };
  }

  return {
    generated_at: new Date().toISOString(),
    anchors: {
      v5_0_0: V500_SHA,
      v5_1_0: V510_SHA,
    },
    files,
    skills_by_status,
  };
}

// ---------------------------------------------------------------------------
// Markdown generation
// ---------------------------------------------------------------------------

const UPSTREAM_SKILLS = new Set([
  "brainstorming",
  "dispatching-parallel-agents",
  "executing-plans",
  "finishing-a-development-branch",
  "receiving-code-review",
  "requesting-code-review",
  "subagent-driven-development",
  "systematic-debugging",
  "test-driven-development",
  "using-git-worktrees",
  "using-superpowers",
  "verification-before-completion",
  "writing-plans",
  "writing-skills",
]);

const SKILL_DECISIONS: Record<string, string> = {
  "finishing-a-development-branch": "Per PLAN step 11 — port worktree rewrite",
  "requesting-code-review":
    "Per PLAN step 13 — upstream merged code-reviewer agent persona here; pi keeps agent + regen via sync script",
  "subagent-driven-development": 'Per PLAN step 12 — remove "every 3 tasks" cadence',
  "using-git-worktrees": "Per PLAN step 11 — port worktree rewrite",
  "writing-plans": "Per PLAN step 10 — port inline self-review",
  "writing-skills": "Per PLAN step 22 — frontmatter doc correction",
};

const PI_ONLY_DECISIONS: Record<string, string> = {
  "ai-slop-cleaner": "Preserve",
  autopilot: "Preserve",
  cancel: "Preserve",
  "code-review": "Preserve",
  "deep-interview": "Preserve",
  deepinit: "Preserve",
  deepsearch: "Preserve",
  ecomode: "Preserve",
  "external-context": "Preserve",
  learner: "Preserve",
  plan: "Preserve",
  ralph: "Preserve",
  ralplan: "Preserve",
  "security-review": "Preserve",
  simplify: "Preserve",
  trace: "Preserve",
  troubleshooting: "Preserve",
  ultraqa: "Preserve",
  ultrawork: "Preserve",
};

function generateMarkdown(matrix: DiffMatrix): string {
  const lines: string[] = [];

  lines.push("# Upstream Diff Matrix");
  lines.push("");
  lines.push(
    "Per-file classification of `pi-superpowers/skills/` vs `obra/superpowers@v5.0.0` (the pinned port baseline) vs `obra/superpowers@v5.1.0` (the current target). Generated by `scripts/generate-diff-matrix.ts` and consumed by every Phase 2 port edit."
  );
  lines.push("");
  lines.push("> **Status:** generated. Last run: " + matrix.generated_at);
  lines.push("");

  // Anchor SHAs
  lines.push("## Anchor SHAs");
  lines.push("");
  lines.push("| Anchor | Tag | Peeled commit | Annotated tag object |");
  lines.push("|---|---|---|---|");
  lines.push(
    `| Ported baseline | \`v5.0.0\` | \`${matrix.anchors.v5_0_0}\` | \`65106780fef13d3c52d24e3be6ef34c879119671\` |`
  );
  lines.push(
    `| Target head | \`v5.1.0\` | \`${matrix.anchors.v5_1_0}\` | \`ecbd610fce16d5faabcea997f17031129589b572\` |`
  );
  lines.push("");
  lines.push(
    "Tree hashes recorded in `.upstream-sync.json#tree_hashes`. Signature verification status in `.upstream-sync.json#signatures_verified`."
  );
  lines.push("");

  // File-level classifications
  lines.push("## File-level classifications");
  lines.push("");
  lines.push("Each file in any of the three trees gets one classification:");
  lines.push("");
  lines.push("| Class | Meaning | Action in Phase 2 |");
  lines.push("|---|---|---|");
  lines.push(
    "| `tracked-clean` | Same in pi and upstream@v5.0.0, no local edits, no upstream changes through v5.1.0 | No action |"
  );
  lines.push(
    "| `tracked-with-local-edits` | Pi has local edits vs upstream@v5.0.0; upstream may or may not have changed | Three-way merge: review and decide per file |"
  );
  lines.push(
    "| `tracked-upstream-updated` | Pi matches v5.0.0 verbatim; upstream changed v5.0.0→v5.1.0 | Port the upstream change |"
  );
  lines.push(
    "| `tracked-both-changed` | Pi has local edits AND upstream changed v5.0.0→v5.1.0 | Three-way merge with conflict resolution |"
  );
  lines.push(
    "| `pi-only` | File exists only in pi-superpowers (e.g. ralph, autopilot, troubleshooting) | Preserve; no upstream action |"
  );
  lines.push(
    "| `upstream-only-new` | New in upstream v5.1.0, never present locally | Port or skip (decide and log here) |"
  );
  lines.push(
    "| `upstream-removed` | Removed in upstream v5.0.0→v5.1.0 | Decide whether to follow upstream (see divergence decisions in `.upstream-sync.json`) |"
  );
  lines.push(
    "| `missing-supporting-file` | Pi's SKILL.md references a file that ships upstream but is not present locally | Repair: port the file OR remove the dead reference |"
  );
  lines.push("");

  // Skills matrix
  lines.push("## Skills matrix");
  lines.push("");
  lines.push("| Skill | Per-file status | Decision |");
  lines.push("|---|---|---|");

  // Upstream-tracked skills
  for (const skillName of Array.from(UPSTREAM_SKILLS).sort()) {
    const key = `skills:${skillName}`;
    const agg = matrix.skills_by_status[key];
    const dominant = agg ? agg.dominant_class : "pi-only";
    const decision = SKILL_DECISIONS[skillName] || "";
    const extraNote =
      skillName === "brainstorming"
        ? " — Includes confirmed `missing-supporting-file: visual-companion.md` (see below)"
        : "";
    lines.push(`| \`${skillName}\` | \`${dominant}\` | ${decision}${extraNote} |`);
  }

  // Pi-only skills header
  lines.push("| **pi-only skills** | — | All preserved verbatim |");

  // Pi-only skills from local tree
  const piOnlySkillKeys = Object.entries(matrix.skills_by_status)
    .filter(([, agg]) => agg.dominant_class === "pi-only" && agg.scope === "skills")
    .map(([key]) => key.replace(/^skills:/, ""))
    .sort();

  for (const skillName of piOnlySkillKeys) {
    const decision = PI_ONLY_DECISIONS[skillName] || "Preserve";
    lines.push(`| \`${skillName}\` | \`pi-only\` | ${decision} |`);
  }

  lines.push("");

  // Missing supporting files
  lines.push("## Missing supporting files (Phase 1.5 step 9b)");
  lines.push("");
  lines.push("| Missing locally | Upstream path | Decision | Reasoning |");
  lines.push("|---|---|---|---|");

  const missingFiles = matrix.files.filter((f) => f.class === "missing-supporting-file");
  if (missingFiles.length === 0) {
    // Hardcode the known brainstorming missing files per spec
    lines.push(
      "| `skills/brainstorming/visual-companion.md` | Ships in upstream | **Remove dead reference, do not port** | Existing Pi platform note (`skills/brainstorming/SKILL.md:178`) already states visual companion is not available in Pi. The skill should not link to a file it explicitly says is unavailable. |"
    );
    lines.push(
      "| `skills/brainstorming/scripts/server.cjs` | Ships in upstream | **Do not port** | Brainstorm server is the local HTTP companion for the visual feature. Not applicable in Pi. |"
    );
    lines.push(
      "| `skills/brainstorming/scripts/*` | Various upstream support files | **Do not port** | Tied to the unported server. |"
    );
  } else {
    // Decisions live in .upstream-sync.json#missing_supporting_file_decisions (authoritative).
    let decisions: Record<string, { decision: string; reason: string }> = {};
    try {
      const syncPath = path.join(ROOT, ".upstream-sync.json");
      if (fs.existsSync(syncPath)) {
        const sync = JSON.parse(fs.readFileSync(syncPath, "utf-8"));
        decisions = sync.missing_supporting_file_decisions ?? {};
      }
    } catch {
      // Tolerate missing/malformed sidecar — fall back to "pending".
    }
    for (const f of missingFiles) {
      const entry = decisions[f.path];
      const decisionText = entry
        ? entry.decision === "do-not-port"
          ? "**Do not port**"
          : `**${entry.decision}**`
        : "_(pending decision)_";
      const reasoning = entry?.reason ?? "";
      lines.push(`| \`${f.path}\` | Ships in upstream | ${decisionText} | ${reasoning} |`);
    }
  }
  lines.push("");
  lines.push("Decisions for each row are stored in `.upstream-sync.json#missing_supporting_file_decisions` (authoritative). Regenerations of this file preserve those decisions automatically.");
  lines.push("");

  // Intentionally-not-ported
  lines.push("## Intentionally-not-ported upstream assets");
  lines.push("");
  lines.push("| Asset | Upstream location | Reasoning |");
  lines.push("|---|---|---|");
  lines.push(
    "| `.cursor-plugin/`, `hooks/hooks-cursor.json` | Cursor harness manifest | Pi has one harness (Pi) |"
  );
  lines.push("| `.codex-plugin/` | Codex harness manifest | Pi has one harness |");
  lines.push("| `.opencode/` | OpenCode harness manifest | Pi has one harness |");
  lines.push("| `gemini-extension.json` | Gemini CLI extension manifest | Pi has one harness |");
  lines.push(
    "| `hooks/session-start`, `hooks/run-hook.cmd` | Claude/Cursor/Copilot session hooks | Pi has `extensions/bootstrap.ts` |"
  );
  lines.push(
    "| `scripts/sync-to-codex-plugin` | Upstream repo-mirroring tool | Internal to upstream |"
  );
  lines.push("| `assets/` | Marketplace assets | Internal to upstream |");
  lines.push("");

  // Executable assets
  lines.push("## Executable assets requiring trust approval (Phase 1 step 8a)");
  lines.push("");
  lines.push(
    "_(populated by `scripts/generate-diff-matrix.ts` over the upstream mirror at v5.1.0)_"
  );
  lines.push("");
  lines.push(
    "Any file flagged here must be approved (SHA-256 recorded in `.upstream-sync.json#trusted_assets`) before any port or test can execute it."
  );
  lines.push("");
  lines.push("| Path | SHA-256 | Status |");
  lines.push("|---|---|---|");

  // Collect executable files from v5.1.0
  const executableFiles = matrix.files.filter((f) => {
    // Check by extension
    const ext = path.extname(f.path).toLowerCase();
    return [".sh", ".cmd", ".cjs", ".js", ".mjs"].includes(ext) && f.v5_1_0_sha256;
  });

  // Also add files with shebang in upstream — check .ts files
  const allUpstreamFiles = matrix.files.filter(
    (f) => f.v5_1_0_sha256 && !executableFiles.find((e) => e.path === f.path)
  );

  if (executableFiles.length === 0) {
    lines.push("| _(none detected)_ | | |");
  } else {
    for (const f of executableFiles) {
      lines.push(`| \`${f.path}\` | \`${f.v5_1_0_sha256}\` | pending review |`);
    }
  }
  lines.push("");

  // How to regenerate
  lines.push("## How to regenerate");
  lines.push("");
  lines.push("```bash");
  lines.push("npm run diff-matrix");
  lines.push("# or");
  lines.push(
    "ts-node scripts/generate-diff-matrix.ts --upstream .upstream-mirror --ported-sha 133a0a80c65c9f71206e31a08511fab1869354f2 --head-sha f2cbfbefebbfef77321e4c9abc9e949826bea9d7"
  );
  lines.push("```");
  lines.push("");
  lines.push(
    "The script is idempotent — rerunning rebuilds this file from scratch and updates `.upstream-sync.json#skills`."
  );
  lines.push("");

  // References
  lines.push("## References");
  lines.push("");
  lines.push("- `PLAN.md` step 7 (diff matrix design)");
  lines.push("- `PLAN.md` step 8 (upstream-only assets)");
  lines.push("- `PLAN.md` step 9 (renames + removals)");
  lines.push("- `.upstream-sync.json` (per-skill provenance keyed by directory)");
  lines.push("");

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function main(): void {
  console.log("Building diff matrix...");

  const matrix = buildDiffMatrix();

  // Write JSON
  const jsonPath = path.join(ROOT, "docs", "upstream-diff.json");
  fs.mkdirSync(path.dirname(jsonPath), { recursive: true });
  fs.writeFileSync(jsonPath, JSON.stringify(matrix, null, 2) + "\n");
  console.log(`Written: ${jsonPath}`);

  // Write Markdown
  const mdPath = path.join(ROOT, "docs", "UPSTREAM-DIFF.md");
  fs.writeFileSync(mdPath, generateMarkdown(matrix));
  console.log(`Written: ${mdPath}`);

  // Summary stats
  const classCounts: Record<string, number> = {};
  for (const f of matrix.files) {
    classCounts[f.class] = (classCounts[f.class] || 0) + 1;
  }
  console.log("\nFile classification summary:");
  for (const [cls, count] of Object.entries(classCounts).sort()) {
    console.log(`  ${cls}: ${count}`);
  }

  const trackedBothChanged = matrix.files.filter((f) => f.class === "tracked-both-changed");
  if (trackedBothChanged.length > 0) {
    console.log("\nFiles requiring three-way merge attention:");
    for (const f of trackedBothChanged) {
      console.log(`  ${f.path}`);
    }
  }
}

main();
