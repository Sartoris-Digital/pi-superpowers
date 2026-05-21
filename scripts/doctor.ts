#!/usr/bin/env tsx
/**
 * scripts/doctor.ts
 *
 * `superpowers doctor` — config audit and reversible migration CLI.
 *
 * Usage:
 *   npx tsx scripts/doctor.ts                       # read-only audit
 *   npx tsx scripts/doctor.ts --json                # JSON report
 *   npx tsx scripts/doctor.ts --fix                 # apply non-destructive rewrites
 *   npx tsx scripts/doctor.ts --restore [ts|latest] [--scope project|user|both]
 *
 * Scope-aware backups:
 *   Project-scope files → <cwd>/.pi/.superpowers-backup/<ts>/
 *   User-scope files    → ~/.pi/.superpowers-backup/<ts>/
 *
 * See PLAN.md steps 40c, 40c1, 40c2 and docs/RUNBOOK.md for the full spec.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { Value } from "@sinclair/typebox/value";
import { AgentFrontmatterSchema } from "../extensions/_schemas.js";
import {
  isProtectedAgent,
  isOverrideAllowed,
} from "../extensions/_protected-agents.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DOCTOR_VERSION = "3.0.0-rc.0";

/** Deprecated config keys whose presence in `.pi/code-review.json` indicates
 *  legacy state. Their canonical home is now `.pi/superpowers.json`. */
const DEPRECATED_CODE_REVIEW_KEYS = [
  "models",
  "routing",
  "persistence",
  "delegation",
] as const;

/** Heuristic: literal Claude model IDs. */
const CLAUDE_MODEL_RE = /^claude-(haiku|sonnet|opus)-\d+(-\d+)?$/i;

type Scope = "project" | "user";
type Severity = "P0" | "P1" | "P2" | "P3";

export interface Finding {
  severity: Severity;
  file: string;            // absolute path
  scope: Scope;
  kind: string;            // machine-readable identifier
  message: string;         // human-readable description
  remediation?: string;
  fixable: boolean;
}

export interface DoctorReport {
  doctor_version: string;
  ts: string;
  findings: Finding[];
  summary: Record<Severity, number>;
}

export interface ManifestFileEntry {
  relative_path: string;
  original_sha256: string;
  new_sha256: string;
  scope: Scope;
}

export interface BackupManifest {
  scope: Scope;
  root: string;            // absolute root directory (cwd or ~ + /.pi)
  ts: string;
  doctor_version: string;
  files: ManifestFileEntry[];
}

// ---------------------------------------------------------------------------
// Roots
// ---------------------------------------------------------------------------

export interface Roots {
  cwd: string;
  home: string;
  projectPiDir: string;          // <cwd>/.pi
  userPiDir: string;             // ~/.pi
  projectBackupRoot: string;     // <cwd>/.pi/.superpowers-backup
  userBackupRoot: string;        // ~/.pi/.superpowers-backup
  allowlistPath: string;         // <cwd>/.pi/protected-agent-allowlist.json
}

export function resolveRoots(cwd?: string, home?: string): Roots {
  const _cwd = cwd ?? process.cwd();
  const _home = home ?? os.homedir();
  const projectPiDir = path.join(_cwd, ".pi");
  const userPiDir = path.join(_home, ".pi");
  return {
    cwd: _cwd,
    home: _home,
    projectPiDir,
    userPiDir,
    projectBackupRoot: path.join(projectPiDir, ".superpowers-backup"),
    userBackupRoot: path.join(userPiDir, ".superpowers-backup"),
    allowlistPath: path.join(projectPiDir, "protected-agent-allowlist.json"),
  };
}

// ---------------------------------------------------------------------------
// Atomic writes + sha256
// ---------------------------------------------------------------------------

function sha256(content: string | Buffer): string {
  const buf = typeof content === "string" ? Buffer.from(content, "utf-8") : content;
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function atomicWriteFile(target: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
  const fd = fs.openSync(tmp, "w");
  try {
    const buf = typeof content === "string" ? Buffer.from(content, "utf-8") : content;
    fs.writeSync(fd, buf);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, target);
}

// ---------------------------------------------------------------------------
// Frontmatter parsing
// ---------------------------------------------------------------------------

interface FrontmatterParse {
  raw: string;
  body: string;
  data: Record<string, unknown>;
  startIndex: number;     // index of first `---`
  endIndex: number;       // index just past closing `---\n`
}

/**
 * Minimal YAML frontmatter parser sufficient for agent .md headers.
 * Supports: key: value, key: [a, b, c], key: "value", quoted strings,
 * booleans (true/false), numbers, and bare strings.
 *
 * This is intentionally narrow — agent frontmatter uses a tiny YAML subset.
 */
function parseFrontmatter(content: string): FrontmatterParse | null {
  if (!content.startsWith("---\n") && !content.startsWith("---\r\n")) return null;
  const newlineLen = content.startsWith("---\r\n") ? 5 : 4;
  const rest = content.slice(newlineLen);
  // Find closing ---
  const closeRe = /\r?\n---\r?\n/;
  const match = closeRe.exec(rest);
  if (!match) return null;
  const yaml = rest.slice(0, match.index);
  const endIndex = newlineLen + match.index + match[0].length;
  const body = content.slice(endIndex);
  const data: Record<string, unknown> = {};
  for (const lineRaw of yaml.split(/\r?\n/)) {
    const line = lineRaw.replace(/\s+$/, "");
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    let value: string = line.slice(idx + 1).trim();
    if (!key) continue;
    // Inline array
    if (value.startsWith("[") && value.endsWith("]")) {
      const inner = value.slice(1, -1).trim();
      const items: string[] = inner.length === 0
        ? []
        : inner.split(",").map((s) => s.trim().replace(/^['"]|['"]$/g, "")).filter((s) => s.length > 0);
      data[key] = items;
      continue;
    }
    // Quoted string
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      data[key] = value.slice(1, -1);
      continue;
    }
    if (value === "true") {
      data[key] = true;
      continue;
    }
    if (value === "false") {
      data[key] = false;
      continue;
    }
    if (/^-?\d+(\.\d+)?$/.test(value)) {
      data[key] = Number(value);
      continue;
    }
    if (value.length === 0) {
      data[key] = "";
      continue;
    }
    data[key] = value;
  }
  return {
    raw: yaml,
    body,
    data,
    startIndex: 0,
    endIndex,
  };
}

/** Serialise an object back into a minimal YAML frontmatter block (without --- delimiters). */
function serializeFrontmatter(data: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(data)) {
    if (Array.isArray(v)) {
      lines.push(`${k}: [${v.map((item) => String(item)).join(", ")}]`);
    } else if (typeof v === "string") {
      lines.push(`${k}: ${v}`);
    } else if (typeof v === "boolean" || typeof v === "number") {
      lines.push(`${k}: ${v}`);
    } else {
      lines.push(`${k}: ${JSON.stringify(v)}`);
    }
  }
  return lines.join("\n") + "\n";
}

function rebuildAgentFile(parsed: FrontmatterParse, newData: Record<string, unknown>): string {
  return `---\n${serializeFrontmatter(newData)}---\n${parsed.body}`;
}

// ---------------------------------------------------------------------------
// Tier resolution
// ---------------------------------------------------------------------------

interface ModelsBlock {
  fast?: string;
  standard?: string;
  reasoning?: string;
}

/**
 * Given a literal model ID and the models block, return the tier alias whose
 * value matches the ID. Returns null if no match.
 */
function modelToTier(modelId: string, models: ModelsBlock | undefined): "fast" | "standard" | "reasoning" | null {
  if (!models) return null;
  if (models.fast === modelId) return "fast";
  if (models.standard === modelId) return "standard";
  if (models.reasoning === modelId) return "reasoning";
  return null;
}

/**
 * Best-effort heuristic when the models block is missing or doesn't include the ID.
 * Pattern: claude-haiku-* → fast, claude-sonnet-* → standard, claude-opus-* → reasoning.
 */
function heuristicModelToTier(modelId: string): "fast" | "standard" | "reasoning" | null {
  const m = /^claude-(haiku|sonnet|opus)-/i.exec(modelId);
  if (!m) return null;
  const family = m[1].toLowerCase();
  if (family === "haiku") return "fast";
  if (family === "sonnet") return "standard";
  if (family === "opus") return "reasoning";
  return null;
}

// ---------------------------------------------------------------------------
// File scope classification
// ---------------------------------------------------------------------------

function classifyScope(absPath: string, roots: Roots): Scope {
  // Compare against userPiDir first because on some setups cwd could be inside ~/.
  // We treat anything under ~/.pi as user scope, anything else as project.
  const norm = path.resolve(absPath);
  if (norm === roots.userPiDir || norm.startsWith(roots.userPiDir + path.sep)) {
    return "user";
  }
  return "project";
}

function scopeBackupRoot(scope: Scope, roots: Roots): string {
  return scope === "project" ? roots.projectBackupRoot : roots.userBackupRoot;
}

function scopeBase(scope: Scope, roots: Roots): string {
  return scope === "project" ? roots.cwd : roots.home;
}

// ---------------------------------------------------------------------------
// Audit: per-file scanners
// ---------------------------------------------------------------------------

function readJsonSafe(filePath: string): { ok: true; value: unknown } | { ok: false; error: string } {
  if (!fs.existsSync(filePath)) return { ok: false, error: "missing" };
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    return { ok: true, value: JSON.parse(raw) };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

function auditSuperpowersJson(filePath: string, scope: Scope): Finding[] {
  const findings: Finding[] = [];
  const result = readJsonSafe(filePath);
  if (!result.ok) return findings;
  const data = result.value as Record<string, unknown>;

  const models = data.models as Record<string, unknown> | undefined;
  if (models && typeof models === "object") {
    for (const tier of ["fast", "standard", "reasoning"] as const) {
      const v = models[tier];
      if (typeof v === "string" && CLAUDE_MODEL_RE.test(v)) {
        findings.push({
          severity: "P2",
          file: filePath,
          scope,
          kind: "literal-claude-sku-in-models",
          message: `models.${tier} is a literal Claude model ID "${v}". Use tier alias semantics instead.`,
          remediation: `Replace literal model ID with provider-neutral default OR keep but document; doctor --fix will normalise this entry.`,
          fixable: true,
        });
      }
    }
  }
  return findings;
}

function auditCodeReviewJson(filePath: string, scope: Scope): Finding[] {
  const findings: Finding[] = [];
  const result = readJsonSafe(filePath);
  if (!result.ok) return findings;
  const data = result.value as Record<string, unknown>;

  for (const k of DEPRECATED_CODE_REVIEW_KEYS) {
    if (k in data) {
      findings.push({
        severity: "P3",
        file: filePath,
        scope,
        kind: "deprecated-code-review-key",
        message: `.pi/code-review.json contains deprecated key "${k}" — canonical home is .pi/superpowers.json.`,
        remediation: `Move ${k} to .pi/superpowers.json and delete from .pi/code-review.json.`,
        fixable: false,
      });
    }
  }
  return findings;
}

function auditAgentFile(filePath: string, scope: Scope, roots: Roots, models: ModelsBlock | undefined): Finding[] {
  const findings: Finding[] = [];
  if (!fs.existsSync(filePath)) return findings;
  const content = fs.readFileSync(filePath, "utf-8");
  const parsed = parseFrontmatter(content);
  if (!parsed) return findings;

  // 1. Schema validation (P0)
  const schemaOk = Value.Check(AgentFrontmatterSchema, parsed.data);
  if (!schemaOk) {
    const errors = [...Value.Errors(AgentFrontmatterSchema, parsed.data)]
      .map((e) => `${e.path || "/"}: ${e.message}`)
      .slice(0, 5);
    findings.push({
      severity: "P0",
      file: filePath,
      scope,
      kind: "frontmatter-schema-violation",
      message: `Agent frontmatter fails AgentFrontmatterSchema: ${errors.join("; ")}`,
      remediation: `Drop unknown fields; constrain tools to [read, bash, edit, write, grep, find, ls, subagent, state]; constrain tier to [fast, standard, reasoning].`,
      fixable: true,
    });
  }

  // 2. Literal Claude SKU in model field (P2)
  const modelVal = parsed.data["model"];
  if (typeof modelVal === "string" && CLAUDE_MODEL_RE.test(modelVal)) {
    const tier = modelToTier(modelVal, models) ?? heuristicModelToTier(modelVal);
    findings.push({
      severity: "P2",
      file: filePath,
      scope,
      kind: "literal-claude-sku-in-frontmatter",
      message: `Frontmatter model: "${modelVal}" is a literal Claude SKU.${tier ? ` Maps to tier "${tier}".` : ""}`,
      remediation: tier
        ? `Replace with tier: ${tier} (doctor --fix will rewrite).`
        : `No tier alias mapping found in .pi/superpowers.json#models for this SKU.`,
      fixable: tier !== null,
    });
  }

  // 3. Protected-agent override not in allowlist (P1)
  const name = parsed.data["name"];
  if (typeof name === "string" && isProtectedAgent(name)) {
    const check = isOverrideAllowed(name, filePath, content, roots.allowlistPath);
    if (!check.allowed) {
      findings.push({
        severity: "P1",
        file: filePath,
        scope,
        kind: "protected-agent-unallowlisted-override",
        message: `Protected agent override "${name}" at ${filePath} is not in ${roots.allowlistPath} (reason: ${check.reason}).`,
        remediation: `Add an entry to .pi/protected-agent-allowlist.json with path + content_sha256(${sha256(content).slice(0, 16)}…) + reviewer + reason. doctor --fix refuses to auto-fix this; it requires explicit human review.`,
        fixable: false,
      });
    }
  }

  return findings;
}

function listFilesIn(dir: string, suffix: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(suffix))
    .map((d) => path.join(dir, d.name));
}

/**
 * Walk all config + agent surfaces and return findings.
 * Pure (no writes).
 */
export function auditConfigs(roots: Roots): DoctorReport {
  const findings: Finding[] = [];

  const projectSuperpowers = path.join(roots.projectPiDir, "superpowers.json");
  const userSuperpowers = path.join(roots.userPiDir, "superpowers.json");
  const projectCodeReview = path.join(roots.projectPiDir, "code-review.json");

  // Load models block (project takes precedence; falls back to user)
  let models: ModelsBlock | undefined;
  for (const p of [projectSuperpowers, userSuperpowers]) {
    const r = readJsonSafe(p);
    if (r.ok && typeof r.value === "object" && r.value !== null) {
      const m = (r.value as Record<string, unknown>).models;
      if (m && typeof m === "object") {
        models = m as ModelsBlock;
        break;
      }
    }
  }

  // Project-scope configs
  findings.push(...auditSuperpowersJson(projectSuperpowers, "project"));
  findings.push(...auditCodeReviewJson(projectCodeReview, "project"));

  // User-scope configs
  findings.push(...auditSuperpowersJson(userSuperpowers, "user"));

  // Project-scope agents: <cwd>/.pi/agents/*.md
  const projectAgents = path.join(roots.projectPiDir, "agents");
  for (const f of listFilesIn(projectAgents, ".md")) {
    findings.push(...auditAgentFile(f, "project", roots, models));
  }

  // User-scope agents: ~/.pi/agent/agents/*.md (per spec)
  const userAgents = path.join(roots.userPiDir, "agent", "agents");
  for (const f of listFilesIn(userAgents, ".md")) {
    findings.push(...auditAgentFile(f, "user", roots, models));
  }

  const summary: Record<Severity, number> = { P0: 0, P1: 0, P2: 0, P3: 0 };
  for (const f of findings) summary[f.severity]++;

  return {
    doctor_version: DOCTOR_VERSION,
    ts: new Date().toISOString(),
    findings,
    summary,
  };
}

// ---------------------------------------------------------------------------
// applyFix
// ---------------------------------------------------------------------------

interface PreparedRewrite {
  filePath: string;            // absolute target
  scope: Scope;
  relativePath: string;        // relative to scope base (cwd or home)
  originalContent: Buffer;
  originalSha256: string;
  newContent: Buffer;
  newSha256: string;
  legacyContent: Buffer;       // v2-shaped equivalent (what to put under legacy/)
}

interface FixOptions {
  ts?: string;                 // for deterministic tests
}

interface FixResult {
  ts: string;
  applied: PreparedRewrite[];
  skipped: Finding[];          // findings refused (e.g. P1 protected-agent overrides)
  backupDirs: { scope: Scope; dir: string; manifestPath: string }[];
}

function isoTimestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function relativeToBase(absPath: string, base: string): string {
  const rel = path.relative(base, absPath);
  // Reject paths that escape the base (defence in depth)
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`refusing: ${absPath} escapes scope base ${base}`);
  }
  return rel;
}

function prepareSuperpowersRewrite(
  filePath: string,
  scope: Scope,
  roots: Roots,
): PreparedRewrite | null {
  if (!fs.existsSync(filePath)) return null;
  const original = fs.readFileSync(filePath);
  const text = original.toString("utf-8");
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const models = (parsed.models as Record<string, unknown> | undefined) ?? undefined;
  if (!models || typeof models !== "object") return null;

  let dirty = false;
  const nextModels: Record<string, unknown> = { ...models };
  for (const tier of ["fast", "standard", "reasoning"] as const) {
    const v = (models as Record<string, unknown>)[tier];
    if (typeof v === "string" && CLAUDE_MODEL_RE.test(v)) {
      // Tier alias normalisation: replace literal SKU with a documented placeholder
      // that the runtime treats as "use the tier alias default".
      // Concretely we replace with the string "tier:<alias>" so the file no longer
      // pins a specific Claude SKU but loaders that don't understand the placeholder
      // can fall through to defaults.
      nextModels[tier] = `tier:${tier}`;
      dirty = true;
    }
  }
  if (!dirty) return null;

  const next = { ...parsed, models: nextModels };
  const nextText = JSON.stringify(next, null, 2) + "\n";

  return {
    filePath,
    scope,
    relativePath: relativeToBase(filePath, scopeBase(scope, roots)),
    originalContent: original,
    originalSha256: sha256(original),
    newContent: Buffer.from(nextText, "utf-8"),
    newSha256: sha256(nextText),
    legacyContent: original, // v2-shape == original (literal SKUs)
  };
}

function prepareAgentRewrite(
  filePath: string,
  scope: Scope,
  roots: Roots,
  models: ModelsBlock | undefined,
): PreparedRewrite | null {
  if (!fs.existsSync(filePath)) return null;
  const original = fs.readFileSync(filePath);
  const text = original.toString("utf-8");
  const fm = parseFrontmatter(text);
  if (!fm) return null;

  const nextData: Record<string, unknown> = { ...fm.data };
  let dirty = false;

  // 1. Literal Claude SKU → tier alias
  const modelVal = nextData["model"];
  if (typeof modelVal === "string" && CLAUDE_MODEL_RE.test(modelVal)) {
    const tier = modelToTier(modelVal, models) ?? heuristicModelToTier(modelVal);
    if (tier) {
      delete nextData["model"];
      nextData["tier"] = tier;
      dirty = true;
    }
  }

  // 2. Drop schema-violating unknown fields
  const allowedKeys = new Set(["name", "description", "tools", "model", "tier", "source"]);
  for (const k of Object.keys(nextData)) {
    if (!allowedKeys.has(k)) {
      delete nextData[k];
      dirty = true;
    }
  }

  // 3. Schema check on rebuilt frontmatter — if still invalid, leave file alone.
  if (!Value.Check(AgentFrontmatterSchema, nextData)) {
    return null;
  }

  if (!dirty) return null;

  const nextText = rebuildAgentFile(fm, nextData);

  return {
    filePath,
    scope,
    relativePath: relativeToBase(filePath, scopeBase(scope, roots)),
    originalContent: original,
    originalSha256: sha256(original),
    newContent: Buffer.from(nextText, "utf-8"),
    newSha256: sha256(nextText),
    legacyContent: original,
  };
}

export function applyFix(roots: Roots, opts: FixOptions = {}): FixResult {
  const ts = opts.ts ?? isoTimestamp();
  const report = auditConfigs(roots);

  // Refuse to auto-fix P1 protected-agent overrides — surface them.
  const skipped: Finding[] = report.findings.filter((f) => f.severity === "P1");

  // Discover the models block for tier mapping
  const projectSuperpowers = path.join(roots.projectPiDir, "superpowers.json");
  const userSuperpowers = path.join(roots.userPiDir, "superpowers.json");
  let models: ModelsBlock | undefined;
  for (const p of [projectSuperpowers, userSuperpowers]) {
    const r = readJsonSafe(p);
    if (r.ok && typeof r.value === "object" && r.value !== null) {
      const m = (r.value as Record<string, unknown>).models;
      if (m && typeof m === "object") {
        models = m as ModelsBlock;
        break;
      }
    }
  }

  // Collect rewrites
  const rewrites: PreparedRewrite[] = [];

  const sp = prepareSuperpowersRewrite(projectSuperpowers, "project", roots);
  if (sp) rewrites.push(sp);
  const usp = prepareSuperpowersRewrite(userSuperpowers, "user", roots);
  if (usp) rewrites.push(usp);

  const projectAgents = path.join(roots.projectPiDir, "agents");
  for (const f of listFilesIn(projectAgents, ".md")) {
    const r = prepareAgentRewrite(f, "project", roots, models);
    if (r) rewrites.push(r);
  }

  const userAgents = path.join(roots.userPiDir, "agent", "agents");
  for (const f of listFilesIn(userAgents, ".md")) {
    const r = prepareAgentRewrite(f, "user", roots, models);
    if (r) rewrites.push(r);
  }

  // Group by scope
  const byScope: Record<Scope, PreparedRewrite[]> = { project: [], user: [] };
  for (const r of rewrites) byScope[r.scope].push(r);

  const backupDirs: { scope: Scope; dir: string; manifestPath: string }[] = [];

  for (const scope of ["project", "user"] as const) {
    const group = byScope[scope];
    if (group.length === 0) continue;
    const backupRoot = scopeBackupRoot(scope, roots);
    const backupDir = path.join(backupRoot, ts);
    fs.mkdirSync(backupDir, { recursive: true });
    fs.mkdirSync(path.join(backupDir, "legacy"), { recursive: true });

    // 1. Write backups (originals) + legacy/ + write the new file atomically.
    for (const r of group) {
      const backupTarget = path.join(backupDir, r.relativePath);
      atomicWriteFile(backupTarget, r.originalContent);
      const legacyTarget = path.join(backupDir, "legacy", r.relativePath);
      atomicWriteFile(legacyTarget, r.legacyContent);
      atomicWriteFile(r.filePath, r.newContent);
    }

    // 2. Manifest
    const manifest: BackupManifest = {
      scope,
      root: scopeBase(scope, roots),
      ts,
      doctor_version: DOCTOR_VERSION,
      files: group.map((r) => ({
        relative_path: r.relativePath,
        original_sha256: r.originalSha256,
        new_sha256: r.newSha256,
        scope: r.scope,
      })),
    };
    const manifestPath = path.join(backupDir, "manifest.json");
    atomicWriteFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    backupDirs.push({ scope, dir: backupDir, manifestPath });
  }

  return { ts, applied: rewrites, skipped, backupDirs };
}

// ---------------------------------------------------------------------------
// restoreBackup
// ---------------------------------------------------------------------------

interface RestoreOptions {
  ts: string | "latest";
  scope?: "project" | "user" | "both";
}

interface RestoreResult {
  restored: { scope: Scope; relative_path: string; filePath: string }[];
  manifestsRead: string[];
}

function listBackupTimestamps(backupRoot: string): string[] {
  if (!fs.existsSync(backupRoot)) return [];
  return fs.readdirSync(backupRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

function resolveTimestamp(backupRoot: string, ts: string | "latest"): string | null {
  if (ts === "latest") {
    const all = listBackupTimestamps(backupRoot);
    return all.length === 0 ? null : all[all.length - 1];
  }
  const candidate = path.join(backupRoot, ts);
  return fs.existsSync(candidate) ? ts : null;
}

export function restoreBackup(roots: Roots, opts: RestoreOptions): RestoreResult {
  const scope = opts.scope ?? "both";
  const scopes: Scope[] = scope === "both" ? ["project", "user"] : [scope];

  const restored: RestoreResult["restored"] = [];
  const manifestsRead: string[] = [];

  // ── Phase 1: discover + verify every manifest BEFORE writing anything.
  interface PreparedRestore {
    scope: Scope;
    manifestPath: string;
    manifest: BackupManifest;
    backupDir: string;
    entries: { entry: ManifestFileEntry; backupFilePath: string; targetPath: string }[];
  }
  const prepared: PreparedRestore[] = [];

  for (const s of scopes) {
    const backupRoot = scopeBackupRoot(s, roots);
    const resolvedTs = resolveTimestamp(backupRoot, opts.ts);
    if (resolvedTs === null) continue;
    const backupDir = path.join(backupRoot, resolvedTs);
    const manifestPath = path.join(backupDir, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`restore: manifest.json missing at ${manifestPath}`);
    }
    let manifest: BackupManifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as BackupManifest;
    } catch (err) {
      throw new Error(`restore: invalid manifest.json at ${manifestPath}: ${(err as Error).message}`);
    }
    if (manifest.scope !== s) {
      throw new Error(`restore: scope mismatch — manifest at ${manifestPath} declares scope=${manifest.scope}, expected ${s}`);
    }
    manifestsRead.push(manifestPath);

    const entries: PreparedRestore["entries"] = [];
    for (const entry of manifest.files) {
      if (entry.scope !== s) {
        throw new Error(`restore: scope mismatch in manifest entry — file ${entry.relative_path} declares scope=${entry.scope}, expected ${s}`);
      }
      const backupFilePath = path.join(backupDir, entry.relative_path);
      if (!fs.existsSync(backupFilePath)) {
        throw new Error(`restore: backup file missing at ${backupFilePath}`);
      }
      // Verify SHA-256 of the backup file matches the manifest's original_sha256.
      const actualSha = sha256(fs.readFileSync(backupFilePath));
      if (actualSha !== entry.original_sha256) {
        throw new Error(`restore: SHA-256 mismatch for ${backupFilePath} — manifest=${entry.original_sha256}, actual=${actualSha}. Refusing partial restore.`);
      }
      const targetPath = path.join(scopeBase(s, roots), entry.relative_path);
      entries.push({ entry, backupFilePath, targetPath });
    }
    prepared.push({ scope: s, manifestPath, manifest, backupDir, entries });
  }

  // ── Phase 2: atomically restore every file.
  for (const p of prepared) {
    for (const e of p.entries) {
      const content = fs.readFileSync(e.backupFilePath);
      atomicWriteFile(e.targetPath, content);
      restored.push({ scope: p.scope, relative_path: e.entry.relative_path, filePath: e.targetPath });
    }
  }

  return { restored, manifestsRead };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

interface ParsedArgs {
  command: "audit" | "fix" | "restore" | "help";
  json: boolean;
  restoreTs: string | "latest";
  scope: "project" | "user" | "both";
}

function parseArgs(argv: string[]): ParsedArgs {
  // argv passed in is argv.slice(2) by main()
  const out: ParsedArgs = {
    command: "audit",
    json: false,
    restoreTs: "latest",
    scope: "both",
  };

  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === "doctor") {
      i++;
      continue;
    }
    if (a === "--help" || a === "-h") {
      out.command = "help";
    } else if (a === "--json") {
      out.json = true;
    } else if (a === "--fix") {
      out.command = "fix";
    } else if (a === "--restore") {
      out.command = "restore";
      // Optional positional after --restore
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        out.restoreTs = next;
        i++;
      }
    } else if (a === "--scope") {
      const next = argv[i + 1];
      if (next === "project" || next === "user" || next === "both") {
        out.scope = next;
        i++;
      } else {
        throw new Error(`--scope requires one of project|user|both, got: ${next ?? "<missing>"}`);
      }
    } else if (a.startsWith("--")) {
      throw new Error(`unknown flag: ${a}`);
    }
    i++;
  }
  return out;
}

function formatReport(report: DoctorReport): string {
  const lines: string[] = [];
  lines.push(`superpowers doctor ${report.doctor_version}  ${report.ts}`);
  lines.push("");
  lines.push(`P0=${report.summary.P0}  P1=${report.summary.P1}  P2=${report.summary.P2}  P3=${report.summary.P3}`);
  lines.push("");
  if (report.findings.length === 0) {
    lines.push("OK: no findings.");
    return lines.join("\n");
  }
  for (const f of report.findings) {
    lines.push(`[${f.severity}] ${f.kind} (${f.scope})`);
    lines.push(`  file: ${f.file}`);
    lines.push(`  ${f.message}`);
    if (f.remediation) lines.push(`  → ${f.remediation}`);
  }
  return lines.join("\n");
}

export function main(argv: string[] = process.argv.slice(2)): number {
  let args: ParsedArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`doctor: ${(err as Error).message}\n`);
    return 2;
  }

  if (args.command === "help") {
    process.stdout.write(`superpowers doctor — config audit + reversible migration

Usage:
  superpowers doctor                    Audit (read-only). Exit 1 if P0/P1 found.
  superpowers doctor --json             Audit, emit structured JSON report.
  superpowers doctor --fix              Apply non-destructive rewrites with backup.
  superpowers doctor --restore [<ts>]   Restore from backup (default: latest).
  superpowers doctor --scope <s>        project | user | both (default: both).

Backup location:
  project scope: <cwd>/.pi/.superpowers-backup/<ts>/
  user scope:    ~/.pi/.superpowers-backup/<ts>/

See PLAN.md step 40c for details.
`);
    return 0;
  }

  const roots = resolveRoots();

  if (args.command === "audit") {
    const report = auditConfigs(roots);
    if (args.json) {
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    } else {
      process.stdout.write(formatReport(report) + "\n");
    }
    return report.summary.P0 > 0 || report.summary.P1 > 0 ? 1 : 0;
  }

  if (args.command === "fix") {
    const result = applyFix(roots);
    if (args.json) {
      process.stdout.write(JSON.stringify({
        ts: result.ts,
        applied: result.applied.map((r) => ({
          file: r.filePath,
          scope: r.scope,
          relative_path: r.relativePath,
          original_sha256: r.originalSha256,
          new_sha256: r.newSha256,
        })),
        skipped: result.skipped,
        backups: result.backupDirs,
      }, null, 2) + "\n");
    } else {
      process.stdout.write(`doctor --fix: applied ${result.applied.length} rewrites at ts=${result.ts}\n`);
      for (const r of result.applied) {
        process.stdout.write(`  [${r.scope}] ${r.filePath}\n`);
      }
      for (const b of result.backupDirs) {
        process.stdout.write(`  backup (${b.scope}): ${b.dir}\n`);
      }
      if (result.skipped.length > 0) {
        process.stdout.write(`\nSkipped ${result.skipped.length} finding(s) requiring human review:\n`);
        for (const s of result.skipped) {
          process.stdout.write(`  [${s.severity}] ${s.kind}: ${s.message}\n`);
          if (s.remediation) process.stdout.write(`    → ${s.remediation}\n`);
        }
      }
    }
    return 0;
  }

  if (args.command === "restore") {
    try {
      const result = restoreBackup(roots, { ts: args.restoreTs, scope: args.scope });
      if (args.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        process.stdout.write(`doctor --restore: restored ${result.restored.length} file(s) from ${result.manifestsRead.length} manifest(s)\n`);
        for (const r of result.restored) {
          process.stdout.write(`  [${r.scope}] ${r.filePath}\n`);
        }
      }
      return 0;
    } catch (err) {
      process.stderr.write(`doctor --restore failed: ${(err as Error).message}\n`);
      return 1;
    }
  }

  return 0;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  process.exit(main());
}
