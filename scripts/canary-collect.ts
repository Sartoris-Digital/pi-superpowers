#!/usr/bin/env node
/**
 * scripts/canary-collect.ts
 *
 * Release-owner tool for aggregating canary install evidence during a
 * `*-rc.*` rollout. Run manually each day during the canary window.
 *
 * Usage:
 *   npx tsx scripts/canary-collect.ts --inputs <dir> --rc <version>
 *
 * Inputs:
 *   --inputs <dir>  directory containing one `status-{installer}.json`
 *                   file per canary installer (collected out-of-band:
 *                   ask each canary user to run
 *                   `pi-superpowers status --json > ~/status-me.json`
 *                   and email it to you).
 *   --rc <version>  the release-candidate version string (e.g.
 *                   "3.0.0-rc.0"). Used to namespace the output.
 *
 * Output:
 *   docs/canary/<rc-version>/evidence.json — aggregated, redacted,
 *   health-checked evidence. Promotion gate in PLAN step 42 reads
 *   this file.
 *
 * Behavior:
 *   - Refuses to ingest a report missing the `health` field (a
 *     report without health means the install's event log is dead;
 *     don't aggregate over silent failure).
 *   - Defense-in-depth redaction: even though status --json already
 *     applies the central redaction in _events.ts, this script
 *     re-applies path/secret redaction before aggregation.
 *   - Counts `regression`-category events separately from
 *     `migration` and `info` so the promotion gate can require zero
 *     `regression` while allowing migration events.
 *
 * PLAN.md step 40d.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..");

interface CliArgs {
  inputs: string;
  rc: string;
}

function parseArgs(argv: string[]): CliArgs {
  const args: Partial<CliArgs> = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--inputs") args.inputs = argv[++i];
    else if (argv[i] === "--rc") args.rc = argv[++i];
  }
  if (!args.inputs || !args.rc) {
    console.error("Usage: canary-collect.ts --inputs <dir> --rc <version>");
    process.exit(2);
  }
  return args as CliArgs;
}

interface HealthReport {
  sessions_total: number;
  sessions_with_heartbeat: number;
  sessions_with_disabled_sink: number;
  last_heartbeat_age_sec: number;
}

interface InstallerReport {
  schema_version?: number;
  ts_generated?: string;
  sessions?: Array<{ session_id: string; events_total: number }>;
  health?: HealthReport;
  events_by_category?: Record<string, number>;
  events_by_name?: Record<string, number>;
}

function redactDeep(value: unknown): unknown {
  if (typeof value === "string") {
    const home = process.env.HOME ?? "";
    let v = value;
    if (home && v.startsWith(home)) v = "~" + v.slice(home.length);
    // Absolute paths outside $HOME -> basename only
    v = v.replace(/(^|\s)\/(\S+)/g, (_match, ws: string, rest: string) => {
      const base = path.basename(rest);
      return `${ws}/${base}`;
    });
    return v;
  }
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactDeep(v);
    }
    return out;
  }
  return value;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const inputsDir = path.resolve(args.inputs);
  if (!fs.existsSync(inputsDir) || !fs.statSync(inputsDir).isDirectory()) {
    console.error(`ERROR: inputs dir not found: ${inputsDir}`);
    process.exit(2);
  }

  const reports: Array<{ source: string; report: InstallerReport }> = [];
  const rejected: Array<{ source: string; reason: string }> = [];

  for (const entry of fs.readdirSync(inputsDir)) {
    if (!entry.endsWith(".json")) continue;
    const filePath = path.join(inputsDir, entry);
    let parsed: InstallerReport;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    } catch (e) {
      rejected.push({ source: entry, reason: `unparseable JSON: ${(e as Error).message}` });
      continue;
    }
    if (!parsed.health) {
      rejected.push({ source: entry, reason: "missing required 'health' field — install's event log is dead, cannot aggregate over silent failure" });
      continue;
    }
    reports.push({ source: entry, report: redactDeep(parsed) as InstallerReport });
  }

  const aggregate = {
    rc_version: args.rc,
    generated_at: new Date().toISOString(),
    installer_count: reports.length,
    rejected: rejected,
    health_rollup: {
      installs_total: reports.length,
      installs_with_disabled_sink: reports.filter((r) => (r.report.health?.sessions_with_disabled_sink ?? 0) > 0).length,
      installs_with_stale_heartbeat: reports.filter((r) => (r.report.health?.last_heartbeat_age_sec ?? 0) > 600).length,
      sessions_total: reports.reduce((acc, r) => acc + (r.report.health?.sessions_total ?? 0), 0),
    },
    events_by_category_rollup: {} as Record<string, number>,
    events_by_name_rollup: {} as Record<string, number>,
    promotion_gate: {
      passed: false,
      reasons: [] as string[],
    },
    per_installer: reports.map((r) => ({
      source: r.source,
      health: r.report.health,
      events_by_category: r.report.events_by_category ?? {},
      ts_generated: r.report.ts_generated ?? null,
    })),
  };

  for (const { report } of reports) {
    for (const [cat, n] of Object.entries(report.events_by_category ?? {})) {
      aggregate.events_by_category_rollup[cat] = (aggregate.events_by_category_rollup[cat] ?? 0) + n;
    }
    for (const [name, n] of Object.entries(report.events_by_name ?? {})) {
      aggregate.events_by_name_rollup[name] = (aggregate.events_by_name_rollup[name] ?? 0) + n;
    }
  }

  // Promotion gate: PLAN step 42
  const gateReasons: string[] = [];
  const regressionCount = aggregate.events_by_category_rollup["regression"] ?? 0;
  if (regressionCount > 0) gateReasons.push(`regression-category events present: ${regressionCount}`);
  if (aggregate.health_rollup.installs_with_disabled_sink > 0) gateReasons.push(`installs with disabled event sink: ${aggregate.health_rollup.installs_with_disabled_sink} (silent log failure cannot pass the gate)`);
  if (aggregate.health_rollup.installs_with_stale_heartbeat > 0) gateReasons.push(`installs with stale heartbeat (>600s): ${aggregate.health_rollup.installs_with_stale_heartbeat}`);
  if (rejected.length > 0) gateReasons.push(`${rejected.length} installer reports rejected (see rejected[])`);
  if (reports.length === 0) gateReasons.push("no installer reports collected");

  aggregate.promotion_gate.passed = gateReasons.length === 0;
  aggregate.promotion_gate.reasons = gateReasons;

  const outDir = path.join(REPO_ROOT, "docs", "canary", args.rc);
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, "evidence.json");
  const tmp = `${outFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(aggregate, null, 2) + "\n");
  fs.renameSync(tmp, outFile);

  console.log(`wrote ${path.relative(REPO_ROOT, outFile)}`);
  console.log(`  installer_count: ${aggregate.installer_count}`);
  console.log(`  rejected: ${rejected.length}`);
  console.log(`  promotion_gate.passed: ${aggregate.promotion_gate.passed}`);
  if (!aggregate.promotion_gate.passed) {
    console.log(`  blocked because:`);
    for (const r of gateReasons) console.log(`    - ${r}`);
  }
}

main();
