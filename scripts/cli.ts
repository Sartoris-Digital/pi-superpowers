#!/usr/bin/env node
/**
 * scripts/cli.ts → dist/cli.js
 *
 * Thin dispatcher for the `pi-superpowers` / `superpowers` CLI.
 *
 * Usage:
 *   pi-superpowers <command> [flags]
 *
 * Exit codes:
 *   0  - success
 *   1  - subcommand failure
 *   2  - usage error (unknown subcommand, missing required argument)
 *
 * Module resolution strategy:
 *   All package-internal paths are resolved relative to import.meta.url
 *   (the compiled dist/cli.js location), never relative to process.cwd().
 *   process.cwd() is the USER's project directory and is only used when
 *   reading/writing user-project files such as .pi/superpowers.json.
 *
 *   tsconfig.build.json includes only scripts/cli.ts, so the inferred
 *   rootDir is "scripts/" and the output lands at dist/cli.js — exactly
 *   where package.json#bin expects it.
 *
 *   killswitch and status logic is inlined here (pure node:fs operations)
 *   rather than importing from extensions/ to keep the compilation unit
 *   self-contained.  doctor.js is a separate compilation unit and is
 *   loaded via dynamic import so its absence produces a clear error.
 *
 * No third-party dependencies — node stdlib only.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { spawnSync } from "node:child_process";

// ---------------------------------------------------------------------------
// Package-root resolution
// Walk up from the CLI file location looking for the nearest package.json.
// Works regardless of dist layout (dist/cli.js, dist/scripts/cli.js, etc.).
// ---------------------------------------------------------------------------

const __filename = url.fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function findPackageRoot(startDir: string): string {
  let dir = startDir;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // Fallback to two-up if no package.json found (shouldn't happen in a real install).
  return path.resolve(startDir, "..", "..");
}

const PKG_ROOT = findPackageRoot(__dirname);

// ---------------------------------------------------------------------------
// Argv
//   argv[0] = node binary
//   argv[1] = dist/cli.js
//   argv[2] = subcommand  (forwarded as-is)
//   argv[3+] = subcommand flags
// ---------------------------------------------------------------------------

const subcommand = process.argv[2] ?? "help";
const forwardedArgs = process.argv.slice(3);
const isJson = forwardedArgs.includes("--json");

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

function die(msg: string): never {
  process.stderr.write(`[pi-superpowers] ${msg}\n`);
  process.exit(1);
}

function dieUsage(msg: string): never {
  process.stderr.write(`[pi-superpowers] ${msg}\n`);
  process.stderr.write(`Run \`pi-superpowers help\` for usage.\n`);
  process.exit(2);
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(data, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

function printHelp(): void {
  process.stdout.write(
    `pi-superpowers <command> [flags]

Commands:
  doctor [args...]                  Inspect and optionally fix .pi/ configs
  status [--json] [--since <iso>]   Show aggregated event-log status
  killswitch <set|clear|status>     Read/write the on-disk kill switch
  drift-check [--offline]           Check for upstream skill drift
  sync-status [--json]              Pretty-print .upstream-sync.json summary
  rollback-skill <name>             Restore a v2 skill snapshot from the bundle
  help                              Print this help text

Flags:
  --json            Emit output as JSON where supported
  --offline         (drift-check) Use local mirror cache
  --since <iso>     (status) Filter events after this ISO datetime
  --reason <text>   (killswitch set) Required reason string

Examples:
  pi-superpowers doctor
  pi-superpowers doctor --fix
  pi-superpowers status --json
  pi-superpowers killswitch set safe --reason "rolling back"
  pi-superpowers killswitch clear
  pi-superpowers killswitch status
  pi-superpowers drift-check --offline
  pi-superpowers sync-status
  pi-superpowers rollback-skill brainstorming
`,
  );
}

// ---------------------------------------------------------------------------
// Subcommand: doctor
//
// doctor.ts is compiled separately to dist/doctor.js (not included in
// tsconfig.build.json#include here).  Dynamic import so a missing module
// produces a clear error at invocation time rather than crashing at startup.
// ---------------------------------------------------------------------------

async function runDoctor(): Promise<void> {
  const doctorUrl = url.pathToFileURL(path.join(__dirname, "doctor.js")).href;

  let mod: { main?: (argv: string[]) => number } | null = null;
  try {
    mod = (await import(doctorUrl)) as { main?: (argv: string[]) => number };
  } catch {
    die(
      `doctor module not found at dist/doctor.js.\n` +
        `Build the package first: npm run build\n` +
        `See PLAN.md step 40c for implementation details.`,
    );
  }

  if (typeof mod?.main !== "function") {
    die(`doctor module not found (no main export).`);
  }

  process.exit(mod.main(forwardedArgs));
}

// ---------------------------------------------------------------------------
// Subcommand: status
//
// Reads ~/.pi/logs/superpowers/*.ndjson and aggregates event counts.
// Inlined from extensions/_events.ts#aggregateStatus() — same logic,
// same output shape — so this file stays a single compilation unit.
// ---------------------------------------------------------------------------

interface StatusReport {
  schema_version: 1;
  ts_generated: string;
  window: { since: string | null; until: string };
  sessions: Array<{ session_id: string; started_at: string; events_total: number }>;
  health: {
    sessions_total: number;
    sessions_with_heartbeat: number;
    sessions_with_disabled_sink: number;
    last_heartbeat_age_sec: number | null;
  };
  events_by_category: Record<string, number>;
  events_by_name: Record<string, number>;
}

function aggregateStatus(opts: { since?: string; sessionId?: string } = {}): StatusReport {
  const logDir =
    process.env["PI_SUPERPOWERS_LOG_DIR"] ??
    path.join(os.homedir(), ".pi", "logs", "superpowers");
  const sinceMs = opts.since ? Date.parse(opts.since) : NaN;
  const sinceFilter = Number.isFinite(sinceMs) ? sinceMs : null;

  // Collect .ndjson files.
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(logDir, { withFileTypes: true });
  } catch {
    // Log dir may not exist yet — treat as zero sessions.
  }

  type SessionBucket = {
    started_at: string;
    events_total: number;
    had_heartbeat: boolean;
    sink_disabled: boolean;
    last_heartbeat_ms: number | null;
  };

  const perSession = new Map<string, SessionBucket>();
  const byCategory: Record<string, number> = { info: 0, migration: 0, regression: 0, security: 0 };
  const byName: Record<string, number> = {};

  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith(".ndjson")) continue;
    if (opts.sessionId && !e.name.startsWith(opts.sessionId)) continue;
    const fullPath = path.join(logDir, e.name);
    let raw = "";
    try {
      raw = fs.readFileSync(fullPath, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const ev = obj["event"] as string | undefined;
      const ts = obj["ts"] as string | undefined;
      if (!ev || !ts) continue;
      const tMs = Date.parse(ts);
      if (sinceFilter !== null && Number.isFinite(tMs) && tMs < sinceFilter) continue;
      const sid = (obj["session_id"] as string | undefined) ?? "unknown";
      let bucket = perSession.get(sid);
      if (!bucket) {
        bucket = { started_at: ts, events_total: 0, had_heartbeat: false, sink_disabled: false, last_heartbeat_ms: null };
        perSession.set(sid, bucket);
      }
      bucket.events_total += 1;
      if (Number.isFinite(tMs) && Date.parse(bucket.started_at) > tMs) bucket.started_at = ts;
      if (ev === "log.heartbeat") {
        bucket.had_heartbeat = true;
        if (obj["sink_disabled"] === true) bucket.sink_disabled = true;
        if (Number.isFinite(tMs)) {
          bucket.last_heartbeat_ms = bucket.last_heartbeat_ms === null ? tMs : Math.max(bucket.last_heartbeat_ms, tMs);
        }
      }
      const cat = obj["category"] as string | undefined;
      if (cat && cat in byCategory) byCategory[cat] = (byCategory[cat] ?? 0) + 1;
      byName[ev] = (byName[ev] ?? 0) + 1;
    }
  }

  let sessionsWithHeartbeat = 0;
  let sessionsWithDisabledSink = 0;
  let lastHeartbeatMs: number | null = null;
  const sessions: StatusReport["sessions"] = [];
  for (const [session_id, b] of perSession.entries()) {
    sessions.push({ session_id, started_at: b.started_at, events_total: b.events_total });
    if (b.had_heartbeat) sessionsWithHeartbeat += 1;
    if (b.sink_disabled) sessionsWithDisabledSink += 1;
    if (b.last_heartbeat_ms !== null) {
      lastHeartbeatMs = lastHeartbeatMs === null ? b.last_heartbeat_ms : Math.max(lastHeartbeatMs, b.last_heartbeat_ms);
    }
  }

  const nowMs = Date.now();
  const lastHeartbeatAgeSec =
    lastHeartbeatMs === null ? null : Math.max(0, Math.floor((nowMs - lastHeartbeatMs) / 1000));

  return {
    schema_version: 1,
    ts_generated: new Date(nowMs).toISOString(),
    window: { since: opts.since ?? null, until: new Date(nowMs).toISOString() },
    sessions,
    health: {
      sessions_total: perSession.size,
      sessions_with_heartbeat: sessionsWithHeartbeat,
      sessions_with_disabled_sink: sessionsWithDisabledSink,
      last_heartbeat_age_sec: lastHeartbeatAgeSec,
    },
    events_by_category: byCategory,
    events_by_name: byName,
  };
}

function runStatus(): void {
  const sinceIdx = forwardedArgs.indexOf("--since");
  const since = sinceIdx >= 0 ? forwardedArgs[sinceIdx + 1] : undefined;
  const sessionIdx = forwardedArgs.indexOf("--session");
  const sessionId = sessionIdx >= 0 ? forwardedArgs[sessionIdx + 1] : undefined;

  const report = aggregateStatus({ since, sessionId });

  if (isJson) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return;
  }

  process.stdout.write(`pi-superpowers status\n`);
  process.stdout.write(`─────────────────────\n`);
  process.stdout.write(`sessions_total:                ${report.health.sessions_total}\n`);
  process.stdout.write(`sessions_with_heartbeat:       ${report.health.sessions_with_heartbeat}\n`);
  process.stdout.write(`sessions_with_disabled_sink:   ${report.health.sessions_with_disabled_sink}\n`);
  const age = report.health.last_heartbeat_age_sec;
  process.stdout.write(`last_heartbeat_age_sec:        ${age === null ? "n/a" : age}\n`);
  process.stdout.write(`\nevents by category:\n`);
  for (const [k, v] of Object.entries(report.events_by_category)) {
    process.stdout.write(`  ${k}: ${v}\n`);
  }
}

// ---------------------------------------------------------------------------
// Subcommand: killswitch
//
// Inlined from extensions/_killswitch.ts — same on-disk format, same atomic
// write helper — so this file stays a single compilation unit.
//
// Killswitch file: ~/.pi/state/superpowers-killswitch.json
//   { mode: "off"|"safe"|"disabled", set_at: string, reason: string, set_by: string }
// ---------------------------------------------------------------------------

type KillSwitchMode = "off" | "safe" | "disabled";

interface KillSwitchState {
  mode: KillSwitchMode;
  set_at: string;
  reason: string;
  set_by: string;
}

function killswitchPath(): string {
  return path.join(os.homedir(), ".pi", "state", "superpowers-killswitch.json");
}

function isKillSwitchState(v: unknown): v is KillSwitchState {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    (o["mode"] === "off" || o["mode"] === "safe" || o["mode"] === "disabled") &&
    typeof o["set_at"] === "string" &&
    typeof o["reason"] === "string" &&
    typeof o["set_by"] === "string"
  );
}

function readKillSwitch(): KillSwitchState | null {
  const fp = killswitchPath();
  if (!fs.existsSync(fp)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(fp, "utf-8"));
  } catch {
    process.stderr.write(`[pi-superpowers] WARNING: killswitch file malformed: ${fp}\n`);
    return null;
  }
  if (!isKillSwitchState(raw)) {
    process.stderr.write(`[pi-superpowers] WARNING: killswitch schema mismatch: ${fp}\n`);
    return null;
  }
  return raw;
}

function writeKillSwitch(mode: KillSwitchMode, reason: string, setBy: string): void {
  const state: KillSwitchState = { mode, set_at: new Date().toISOString(), reason, set_by: setBy };
  atomicWriteJson(killswitchPath(), state);
}

function runKillswitch(): void {
  const subcmd = forwardedArgs[0] ?? "status";

  if (subcmd === "status") {
    const details = readKillSwitch();
    if (isJson) {
      process.stdout.write(JSON.stringify(details ?? { mode: "off" }, null, 2) + "\n");
      return;
    }
    if (!details || details.mode === "off") {
      process.stdout.write(`killswitch: off (no active restriction)\n`);
      return;
    }
    process.stdout.write(`killswitch: ${details.mode}\n`);
    process.stdout.write(`set_at:     ${details.set_at}\n`);
    process.stdout.write(`reason:     ${details.reason || "(none)"}\n`);
    process.stdout.write(`set_by:     ${details.set_by || "(none)"}\n`);
    return;
  }

  if (subcmd === "clear") {
    writeKillSwitch("off", "", "");
    process.stdout.write(`killswitch cleared (mode: off)\n`);
    return;
  }

  if (subcmd === "set") {
    const modeArg = forwardedArgs[1];
    if (modeArg !== "safe" && modeArg !== "disabled") {
      dieUsage(
        `killswitch set requires a mode: safe | disabled\n` +
          `  Example: pi-superpowers killswitch set safe --reason "investigating issue"`,
      );
    }
    const reasonIdx = forwardedArgs.indexOf("--reason");
    const reason = reasonIdx >= 0 ? (forwardedArgs[reasonIdx + 1] ?? "") : "";
    if (!reason) dieUsage(`killswitch set requires --reason <text>`);
    const setBy = process.env["USER"] ?? process.env["USERNAME"] ?? "operator";
    writeKillSwitch(modeArg, reason, setBy);
    process.stdout.write(`killswitch set to "${modeArg}" (reason: ${reason})\n`);
    process.stdout.write(`Run \`pi-superpowers killswitch status\` to verify.\n`);
    return;
  }

  dieUsage(
    `Unknown killswitch subcommand: ${subcmd}\n` +
      `Expected: set <safe|disabled> --reason <text> | clear | status`,
  );
}

// ---------------------------------------------------------------------------
// Subcommand: drift-check
// ---------------------------------------------------------------------------

function runDriftCheck(): void {
  const scriptPath = path.join(PKG_ROOT, "scripts", "check-upstream-drift.sh");

  if (!fs.existsSync(scriptPath)) {
    process.stderr.write(
      `[pi-superpowers] drift checker not yet implemented in this RC.\n` +
        `See PLAN.md step 29 for the planned implementation.\n`,
    );
    process.exit(1);
  }

  const result = spawnSync("bash", [scriptPath, ...forwardedArgs], {
    stdio: "inherit",
    env: process.env,
  });

  if (result.error) die(`drift-check: ${result.error.message}`);
  process.exit(result.status ?? 1);
}

// ---------------------------------------------------------------------------
// Subcommand: sync-status
// ---------------------------------------------------------------------------

function runSyncStatus(): void {
  const syncPath = path.join(PKG_ROOT, ".upstream-sync.json");

  if (!fs.existsSync(syncPath)) die(`.upstream-sync.json not found at ${syncPath}`);

  let sync: Record<string, unknown>;
  try {
    sync = JSON.parse(fs.readFileSync(syncPath, "utf-8")) as Record<string, unknown>;
  } catch (err) {
    die(`.upstream-sync.json is malformed: ${String(err)}`);
  }

  if (isJson) {
    process.stdout.write(JSON.stringify(sync, null, 2) + "\n");
    return;
  }

  const portedVersion = (sync["ported_version"] as string | undefined) ?? "unknown";
  const headVersion = (sync["head_version"] as string | undefined) ?? "unknown";
  const portedSha = (sync["ported_sha"] as string | undefined) ?? "unknown";
  const headSha = (sync["head_sha"] as string | undefined) ?? "unknown";

  const skills = (sync["skills"] as Record<string, { status: string }> | undefined) ?? {};
  const counts: Record<string, number> = {};
  for (const entry of Object.values(skills)) {
    const s = entry.status ?? "unknown";
    counts[s] = (counts[s] ?? 0) + 1;
  }

  process.stdout.write(`pi-superpowers sync-status\n`);
  process.stdout.write(`──────────────────────────\n`);
  process.stdout.write(`upstream:       ${(sync["upstream"] as string | undefined) ?? "unknown"}\n`);
  process.stdout.write(`ported version: ${portedVersion}  (sha: ${portedSha.slice(0, 12)})\n`);
  process.stdout.write(`head version:   ${headVersion}  (sha: ${headSha.slice(0, 12)})\n`);

  if (Object.keys(counts).length > 0) {
    process.stdout.write(`\nskill statuses:\n`);
    for (const [status, n] of Object.entries(counts)) {
      process.stdout.write(`  ${status}: ${n}\n`);
    }
  }

  const tagObjs = sync["tag_objects"] as Record<string, string> | undefined;
  if (tagObjs) {
    process.stdout.write(`\nanchor SHAs:\n`);
    for (const [tag, sha] of Object.entries(tagObjs)) {
      process.stdout.write(`  ${tag}: ${sha}\n`);
    }
  }
}

// ---------------------------------------------------------------------------
// Subcommand: rollback-skill
// ---------------------------------------------------------------------------

function runRollbackSkill(): void {
  const skillName = forwardedArgs[0];
  if (!skillName) {
    dieUsage(
      `rollback-skill requires a skill name.\n` +
        `  Example: pi-superpowers rollback-skill brainstorming`,
    );
  }

  // Guard against path traversal.
  if (
    skillName.includes("/") ||
    skillName.includes("\\") ||
    skillName.includes("..") ||
    skillName === "."
  ) {
    dieUsage(`Invalid skill name: ${skillName}`);
  }

  const snapshotPath = path.join(PKG_ROOT, "dist", "v2-skill-snapshots.tar.gz");
  if (!fs.existsSync(snapshotPath)) {
    die(`v2 skill snapshots bundle not found at dist/v2-skill-snapshots.tar.gz`);
  }

  const skillsRoot = path.join(PKG_ROOT, "skills");

  // Extract skills/<name>/ from the tarball, stripping the leading "skills/" component.
  const result = spawnSync(
    "tar",
    [
      "xzf", snapshotPath,
      "--strip-components=1",
      "--directory", skillsRoot,
      `skills/${skillName}`,
    ],
    { stdio: "inherit", env: process.env },
  );

  if (result.error) die(`rollback-skill: tar failed: ${result.error.message}`);
  if (result.status !== 0) {
    die(
      `rollback-skill: skill "${skillName}" not found in snapshot.\n` +
        `Check that the name matches a v2 bundled skill.`,
    );
  }

  // Record the pin in .pi/superpowers.json in the user's project cwd (if present).
  const piConfigPath = path.join(process.cwd(), ".pi", "superpowers.json");
  if (fs.existsSync(piConfigPath)) {
    let config: Record<string, unknown> = {};
    try {
      config = JSON.parse(fs.readFileSync(piConfigPath, "utf-8")) as Record<string, unknown>;
    } catch {
      // Start from empty on parse error.
    }
    const pins = (config["skill_pins"] as Record<string, string> | undefined) ?? {};
    pins[skillName] = "v2";
    config["skill_pins"] = pins;
    atomicWriteJson(piConfigPath, config);
    process.stdout.write(`Pinned "${skillName}" to v2 in .pi/superpowers.json\n`);
  } else {
    process.stdout.write(
      `Note: .pi/superpowers.json not found in current directory; skill pin not recorded.\n`,
    );
  }

  process.stdout.write(`rollback-skill: "${skillName}" restored to v2 snapshot.\n`);
}

// ---------------------------------------------------------------------------
// Main dispatch
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  switch (subcommand) {
    case "doctor":
      await runDoctor();
      break;
    case "status":
      runStatus();
      break;
    case "killswitch":
      runKillswitch();
      break;
    case "drift-check":
      runDriftCheck();
      break;
    case "sync-status":
      runSyncStatus();
      break;
    case "rollback-skill":
      runRollbackSkill();
      break;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      break;
    default:
      dieUsage(`Unknown subcommand: ${subcommand}`);
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`[pi-superpowers] Unexpected error: ${String(err)}\n`);
  process.exit(1);
});
