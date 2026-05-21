/**
 * Tests for scripts/cli.ts (compiled to dist/cli.js)
 *
 * Each test spawns dist/cli.js as a child process via spawnSync so we test
 * the actual compiled binary, not a mocked module graph.
 *
 * State isolation:
 *   - killswitch tests set HOME to a tmp directory so the real
 *     ~/.pi/state/superpowers-killswitch.json is never touched.
 *   - sync-status tests read the real .upstream-sync.json (it is a committed
 *     fixture; we assert on its known anchor SHAs).
 *   - doctor forwarding tests skip gracefully when dist/doctor.js is absent.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_JS = path.join(REPO_ROOT, "dist", "scripts", "cli.js");

// ---------------------------------------------------------------------------
// Helper: invoke dist/cli.js with the given argv and optional env overrides.
// Returns { stdout, stderr, status }.
// ---------------------------------------------------------------------------

function cli(
  args: string[],
  opts: { env?: Record<string, string>; cwd?: string } = {},
): { stdout: string; stderr: string; status: number } {
  const result = spawnSync(process.execPath, [CLI_JS, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...opts.env },
    cwd: opts.cwd ?? REPO_ROOT,
  });
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    status: result.status ?? 1,
  };
}

// ---------------------------------------------------------------------------
// Temp-HOME management (killswitch tests)
// ---------------------------------------------------------------------------

let tmpHome = "";

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "cli-test-home-"));
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Prerequisite: dist/cli.js must exist (built via `npm run build`)
// ---------------------------------------------------------------------------

it("dist/cli.js exists (npm run build required)", () => {
  expect(fs.existsSync(CLI_JS)).toBe(true);
});

// ---------------------------------------------------------------------------
// help subcommand
// ---------------------------------------------------------------------------

describe("help", () => {
  it("prints usage and exits 0 when subcommand is 'help'", () => {
    const { stdout, status } = cli(["help"]);
    expect(status).toBe(0);
    expect(stdout).toContain("pi-superpowers <command>");
    expect(stdout).toContain("doctor");
    expect(stdout).toContain("status");
    expect(stdout).toContain("killswitch");
    expect(stdout).toContain("drift-check");
    expect(stdout).toContain("sync-status");
    expect(stdout).toContain("rollback-skill");
  });

  it("prints usage and exits 0 with no arguments", () => {
    const { stdout, status } = cli([]);
    expect(status).toBe(0);
    expect(stdout).toContain("pi-superpowers <command>");
  });

  it("prints usage and exits 0 with --help flag", () => {
    const { stdout, status } = cli(["--help"]);
    expect(status).toBe(0);
    expect(stdout).toContain("pi-superpowers <command>");
  });
});

// ---------------------------------------------------------------------------
// Unknown subcommand → exit 2
// ---------------------------------------------------------------------------

describe("unknown subcommand", () => {
  it("exits 2 and prints error for an unknown subcommand", () => {
    const { stderr, status } = cli(["totally-unknown-command"]);
    expect(status).toBe(2);
    expect(stderr).toMatch(/unknown subcommand/i);
    expect(stderr).toContain("totally-unknown-command");
  });

  it("stderr message mentions help for an unknown subcommand", () => {
    const { stderr } = cli(["bogus"]);
    expect(stderr).toContain("pi-superpowers help");
  });
});

// ---------------------------------------------------------------------------
// sync-status
// ---------------------------------------------------------------------------

describe("sync-status", () => {
  it("pretty-prints anchor SHAs from .upstream-sync.json", () => {
    const { stdout, status } = cli(["sync-status"]);
    expect(status).toBe(0);
    // The real .upstream-sync.json contains these two tag entries.
    expect(stdout).toContain("v5.0.0");
    expect(stdout).toContain("v5.1.0");
    expect(stdout).toContain("anchor SHAs");
  });

  it("includes ported and head version numbers", () => {
    const { stdout } = cli(["sync-status"]);
    expect(stdout).toContain("ported version");
    expect(stdout).toContain("head version");
  });

  it("--json emits valid JSON with ported_sha and head_sha", () => {
    const { stdout, status } = cli(["sync-status", "--json"]);
    expect(status).toBe(0);
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    expect(typeof parsed["ported_sha"]).toBe("string");
    expect(typeof parsed["head_sha"]).toBe("string");
    // Verify these are the known anchor SHAs from the committed fixture.
    expect(parsed["ported_sha"]).toBe("133a0a80c65c9f71206e31a08511fab1869354f2");
    expect(parsed["head_sha"]).toBe("f2cbfbefebbfef77321e4c9abc9e949826bea9d7");
  });
});

// ---------------------------------------------------------------------------
// killswitch
// ---------------------------------------------------------------------------

describe("killswitch", () => {
  it("status reports 'off' when no killswitch file exists", () => {
    const { stdout, status } = cli(["killswitch", "status"], { env: { HOME: tmpHome } });
    expect(status).toBe(0);
    expect(stdout).toContain("off");
  });

  it("status --json returns { mode: 'off' } when no killswitch file exists", () => {
    const { stdout, status } = cli(["killswitch", "status", "--json"], { env: { HOME: tmpHome } });
    expect(status).toBe(0);
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    expect(parsed["mode"]).toBe("off");
  });

  it("set safe persists the killswitch and status shows the mode", () => {
    const setResult = cli(
      ["killswitch", "set", "safe", "--reason", "integration-test"],
      { env: { HOME: tmpHome } },
    );
    expect(setResult.status).toBe(0);
    expect(setResult.stdout).toContain("safe");

    const statusResult = cli(["killswitch", "status"], { env: { HOME: tmpHome } });
    expect(statusResult.status).toBe(0);
    expect(statusResult.stdout).toContain("safe");
    expect(statusResult.stdout).toContain("integration-test");
  });

  it("set disabled persists mode 'disabled'", () => {
    cli(["killswitch", "set", "disabled", "--reason", "test-disable"], { env: { HOME: tmpHome } });
    const { stdout } = cli(["killswitch", "status", "--json"], { env: { HOME: tmpHome } });
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    expect(parsed["mode"]).toBe("disabled");
    expect(parsed["reason"]).toBe("test-disable");
  });

  it("clear resets mode to off", () => {
    cli(["killswitch", "set", "safe", "--reason", "to-be-cleared"], { env: { HOME: tmpHome } });
    cli(["killswitch", "clear"], { env: { HOME: tmpHome } });
    const { stdout } = cli(["killswitch", "status", "--json"], { env: { HOME: tmpHome } });
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    expect(parsed["mode"]).toBe("off");
  });

  it("set without --reason exits 2 with usage error", () => {
    const { status, stderr } = cli(
      ["killswitch", "set", "safe"],
      { env: { HOME: tmpHome } },
    );
    expect(status).toBe(2);
    expect(stderr).toContain("--reason");
  });

  it("set with unknown mode exits 2 with usage error", () => {
    const { status, stderr } = cli(
      ["killswitch", "set", "nuclear", "--reason", "test"],
      { env: { HOME: tmpHome } },
    );
    expect(status).toBe(2);
    expect(stderr).toMatch(/mode/i);
  });

  it("killswitch file is NOT written to real HOME", () => {
    cli(["killswitch", "set", "safe", "--reason", "isolation-check"], { env: { HOME: tmpHome } });
    const realKsPath = path.join(os.homedir(), ".pi", "state", "superpowers-killswitch.json");
    // The real home's killswitch should not have "isolation-check" as reason.
    if (fs.existsSync(realKsPath)) {
      const contents = fs.readFileSync(realKsPath, "utf-8");
      expect(contents).not.toContain("isolation-check");
    }
  });
});

// ---------------------------------------------------------------------------
// doctor forwarding
// ---------------------------------------------------------------------------

describe("doctor", () => {
  it("exits 1 with a clear error when dist/doctor.js is absent", () => {
    const doctorPath = path.join(REPO_ROOT, "dist", "scripts", "doctor.js");
    const doctorExists = fs.existsSync(doctorPath);

    if (doctorExists) {
      // If doctor.js is present, skip this absence test.
      return;
    }

    const { status, stderr } = cli(["doctor"]);
    expect(status).toBe(1);
    // Must not be a raw stack trace — must be a human-readable message.
    expect(stderr).toContain("doctor module not found");
    expect(stderr).not.toMatch(/at Object\.<anonymous>/);
  });

  it("forwards --help to doctor when dist/doctor.js is present", () => {
    const doctorPath = path.join(REPO_ROOT, "dist", "scripts", "doctor.js");
    if (!fs.existsSync(doctorPath)) {
      // doctor not built yet — skip forwarding test.
      return;
    }

    // We can't assert specific output without knowing doctor's interface,
    // but we can assert the CLI itself doesn't crash (status 0 or 1 from doctor).
    const { status } = cli(["doctor", "--help"]);
    expect([0, 1]).toContain(status);
  });
});

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

describe("status", () => {
  it("--json emits valid JSON with schema_version: 1", () => {
    // Use a tmp HOME so we don't aggregate the real log dir.
    const { stdout, status } = cli(["status", "--json"], {
      env: { HOME: tmpHome, PI_SUPERPOWERS_LOG_DIR: path.join(tmpHome, "logs") },
    });
    expect(status).toBe(0);
    const parsed = JSON.parse(stdout) as Record<string, unknown>;
    expect(parsed["schema_version"]).toBe(1);
    expect(parsed).toHaveProperty("health");
    expect(parsed).toHaveProperty("sessions");
    expect(parsed).toHaveProperty("events_by_category");
  });

  it("pretty-prints session summary without --json", () => {
    const { stdout, status } = cli(["status"], {
      env: { HOME: tmpHome, PI_SUPERPOWERS_LOG_DIR: path.join(tmpHome, "logs") },
    });
    expect(status).toBe(0);
    expect(stdout).toContain("sessions_total");
    expect(stdout).toContain("events by category");
  });

  it("aggregates events from synthetic NDJSON fixtures", () => {
    const logDir = path.join(tmpHome, "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const lines = [
      JSON.stringify({ ts: "2026-01-01T00:00:00Z", session_id: "s1", event: "bootstrap.injected", category: "info" }),
      JSON.stringify({ ts: "2026-01-01T00:01:00Z", session_id: "s1", event: "subagent.dispatched", category: "info" }),
      JSON.stringify({ ts: "2026-01-01T00:02:00Z", session_id: "s1", event: "schema.validation_failed", category: "regression" }),
    ].join("\n") + "\n";
    fs.writeFileSync(path.join(logDir, "s1.ndjson"), lines);

    const { stdout, status } = cli(["status", "--json"], {
      env: { HOME: tmpHome, PI_SUPERPOWERS_LOG_DIR: logDir },
    });
    expect(status).toBe(0);
    const report = JSON.parse(stdout) as {
      health: { sessions_total: number };
      events_by_category: Record<string, number>;
      events_by_name: Record<string, number>;
    };
    expect(report.health.sessions_total).toBe(1);
    expect(report.events_by_category["info"]).toBe(2);
    expect(report.events_by_category["regression"]).toBe(1);
    expect(report.events_by_name["bootstrap.injected"]).toBe(1);
  });
});
