import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  emitEvent,
  startHeartbeat,
  stopHeartbeat,
  aggregateStatus,
  resetEventModule,
} from "../extensions/_events.js";

/** Read the only NDJSON file in dir as parsed event objects. */
function readEventsFromDir(dir: string): Array<Record<string, unknown>> {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".ndjson")).sort();
  const out: Array<Record<string, unknown>> = [];
  for (const name of files) {
    const raw = fs.readFileSync(path.join(dir, name), "utf8");
    for (const line of raw.split("\n")) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // tolerate partial lines in tests too
      }
    }
  }
  return out;
}

function readEventsFromFile(filePath: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  return raw
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((v): v is Record<string, unknown> => v !== null);
}

describe("_events", () => {
  let logDir: string;
  let fakeHome: string;
  let prevEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "events-home-"));
    logDir = path.join(fakeHome, ".pi", "logs", "superpowers");
    prevEnv = {
      PI_SUPERPOWERS_LOG_DIR: process.env.PI_SUPERPOWERS_LOG_DIR,
      PI_SESSION_ID: process.env.PI_SESSION_ID,
      CLAUDE_SESSION_ID: process.env.CLAUDE_SESSION_ID,
      CLAUDECODE_SESSION_ID: process.env.CLAUDECODE_SESSION_ID,
      PI_SUPERPOWERS_LOG_MAX_FILE_BYTES: process.env.PI_SUPERPOWERS_LOG_MAX_FILE_BYTES,
      PI_SUPERPOWERS_LOG_MAX_BYTES: process.env.PI_SUPERPOWERS_LOG_MAX_BYTES,
      PI_SUPERPOWERS_LOG_RETENTION_DAYS: process.env.PI_SUPERPOWERS_LOG_RETENTION_DAYS,
      HOME: process.env.HOME,
    };
    process.env.PI_SUPERPOWERS_LOG_DIR = logDir;
    process.env.PI_SESSION_ID = "test-session";
    process.env.HOME = fakeHome;
    delete process.env.CLAUDE_SESSION_ID;
    delete process.env.CLAUDECODE_SESSION_ID;
    resetEventModule();
  });

  afterEach(() => {
    stopHeartbeat();
    resetEventModule();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // No-leak: secret bearing prompts under unknown fields must NOT appear
  // -------------------------------------------------------------------------
  it("does not leak secret-bearing prompts passed as unknown fields", () => {
    const secret = "SUPER_SECRET_TOKEN_abcdef0123456789_PLEASE_REDACT";
    emitEvent("subagent.dispatched", {
      subject: "subagent:worker",
      mode: "single",
      tier: "fast",
      parent_depth: 0,
      tokens_reserved: 100,
      // unknown field carrying secret
      raw_prompt: `Hey model, here is my API key: ${secret} please help`,
    });
    const events = readEventsFromDir(logDir);
    expect(events.length).toBe(1);
    const blob = JSON.stringify(events[0]);
    expect(blob.includes(secret)).toBe(false);
    expect(blob.includes("raw_prompt")).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Drop unknown fields: caller passes known + bad, only known appears
  // -------------------------------------------------------------------------
  it("drops unknown fields silently", () => {
    emitEvent("worktree.created", {
      subject: "worktree:feat-x",
      via: "git_worktree",
      branch: "feature/x",
      // unknown
      badField: "leak-me",
      anotherBad: 42,
    });
    const events = readEventsFromDir(logDir);
    expect(events.length).toBe(1);
    const ev = events[0]!;
    expect(ev.via).toBe("git_worktree");
    expect(ev.branch).toBe("feature/x");
    expect("badField" in ev).toBe(false);
    expect("anotherBad" in ev).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Path redaction: $HOME → ~, other absolute → basename
  // -------------------------------------------------------------------------
  it("redacts $HOME paths to ~ and other absolute paths to basename", () => {
    emitEvent("subagent.version_skew_detected", {
      subject: "subagent:worker",
      parent_version: "3.0.0",
      child_version: "2.2.0",
      parent_path: path.join(fakeHome, "foo", "bar"),
      child_path: "/etc/passwd",
    });
    const events = readEventsFromDir(logDir);
    expect(events.length).toBe(1);
    const ev = events[0]!;
    expect(ev.parent_path).toBe("~" + path.sep + "foo" + path.sep + "bar");
    expect(ev.child_path).toBe("passwd");
  });

  // -------------------------------------------------------------------------
  // Schema rejection: unknown event + missing required field → not written
  // -------------------------------------------------------------------------
  it("rejects unknown event names without writing", () => {
    // @ts-expect-error testing runtime rejection of unknown event
    emitEvent("not.a.real.event", { subject: "extension:bootstrap" });
    expect(fs.existsSync(logDir) ? readEventsFromDir(logDir) : []).toEqual([]);
  });

  it("rejects events missing required fields without writing", () => {
    // tier is required but omitted
    emitEvent("subagent.dispatched", {
      subject: "subagent:worker",
      mode: "single",
      parent_depth: 0,
      tokens_reserved: 100,
    });
    const events = fs.existsSync(logDir) ? readEventsFromDir(logDir) : [];
    expect(events.length).toBe(0);
  });

  it("rejects events with invalid subject kind", () => {
    emitEvent("subagent.dispatched", {
      // skill kind not allowed on subagent.dispatched
      subject: "skill:brainstorming",
      mode: "single",
      tier: "fast",
      parent_depth: 0,
      tokens_reserved: 100,
    });
    const events = fs.existsSync(logDir) ? readEventsFromDir(logDir) : [];
    expect(events.length).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Sink failure: unwritable dir → no throw, single warning, disabled
  // -------------------------------------------------------------------------
  it("disables sink on unwritable directory without throwing", () => {
    // Pre-create logDir parent as a regular file so mkdir + open will fail.
    // We accomplish this by pointing log dir at a path that collides with a file.
    const collisionFile = path.join(fakeHome, "collision");
    fs.writeFileSync(collisionFile, "not a directory");
    process.env.PI_SUPERPOWERS_LOG_DIR = path.join(collisionFile, "subdir");
    resetEventModule();

    const warnings: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: (s: string) => boolean }).write = (s: string) => {
      warnings.push(s);
      return true;
    };
    try {
      expect(() => {
        emitEvent("worktree.created", {
          subject: "worktree:x",
          via: "git_worktree",
          branch: "main",
        });
      }).not.toThrow();
      // Second emit should NOT produce another warning.
      emitEvent("worktree.created", {
        subject: "worktree:x",
        via: "git_worktree",
        branch: "main",
      });
    } finally {
      (process.stderr as unknown as { write: typeof origWrite }).write = origWrite;
    }
    const sinkWarnings = warnings.filter((w) => w.includes("event log sink disabled"));
    expect(sinkWarnings.length).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Rotation: exceed max file bytes → roll to <session>-1.ndjson
  // -------------------------------------------------------------------------
  it("rotates to <session>-1.ndjson when per-file cap exceeded", () => {
    process.env.PI_SUPERPOWERS_LOG_MAX_FILE_BYTES = "512";
    resetEventModule();

    // Each event is ~200 bytes; emit enough to force rotation.
    for (let i = 0; i < 10; i++) {
      emitEvent("persistence.iteration", {
        subject: "loop:persistence",
        loop_id: `loop-${i}`,
        iteration: i,
        max_iterations: 50,
      });
    }
    const files = fs.readdirSync(logDir).filter((f) => f.endsWith(".ndjson")).sort();
    expect(files).toContain("test-session.ndjson");
    expect(files.some((f) => f.startsWith("test-session-") && f.endsWith(".ndjson"))).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Age cap: pre-place old file → deleted at module load (next emit)
  // -------------------------------------------------------------------------
  it("deletes files older than retention days at module load", () => {
    process.env.PI_SUPERPOWERS_LOG_RETENTION_DAYS = "1";
    fs.mkdirSync(logDir, { recursive: true });
    const oldFile = path.join(logDir, "ancient-session.ndjson");
    fs.writeFileSync(oldFile, '{"ts":"old"}\n');
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    fs.utimesSync(oldFile, old, old);
    resetEventModule();

    // Trigger init (which runs retention scan).
    emitEvent("worktree.created", {
      subject: "worktree:x",
      via: "git_worktree",
      branch: "main",
    });
    expect(fs.existsSync(oldFile)).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Heartbeat lifecycle
  // -------------------------------------------------------------------------
  it("emits at least 2 heartbeats within 250ms at 100ms interval", async () => {
    startHeartbeat(0.1); // 100ms
    await new Promise((r) => setTimeout(r, 280));
    stopHeartbeat();
    const events = readEventsFromDir(logDir);
    const heartbeats = events.filter((e) => e.event === "log.heartbeat");
    expect(heartbeats.length).toBeGreaterThanOrEqual(2);
    for (const hb of heartbeats) {
      expect(typeof hb.log_dir_bytes).toBe("number");
      expect(typeof hb.write_errors_since_last).toBe("number");
      expect(typeof hb.sink_disabled).toBe("boolean");
    }
  });

  // -------------------------------------------------------------------------
  // Aggregation across multiple session files
  // -------------------------------------------------------------------------
  it("aggregates counts per category and event across session files", () => {
    fs.mkdirSync(logDir, { recursive: true });
    const fileA = path.join(logDir, "session-a.ndjson");
    const fileB = path.join(logDir, "session-b.ndjson");
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      fileA,
      [
        JSON.stringify({
          ts: nowIso,
          session_id: "session-a",
          event: "subagent.dispatched",
          category: "info",
          subject: "subagent:worker",
        }),
        JSON.stringify({
          ts: nowIso,
          session_id: "session-a",
          event: "log.heartbeat",
          category: "info",
          subject: "extension:event-log",
          sink_disabled: false,
        }),
        // tolerate truncated trailing line
        '{"event":"truncated',
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      fileB,
      [
        JSON.stringify({
          ts: nowIso,
          session_id: "session-b",
          event: "schema.legacy_config_found",
          category: "migration",
          subject: "cli:doctor",
        }),
        JSON.stringify({
          ts: nowIso,
          session_id: "session-b",
          event: "schema.validation_failed",
          category: "regression",
          subject: "extension:agents",
        }),
      ].join("\n") + "\n",
    );

    const report = aggregateStatus();
    expect(report.schema_version).toBe(1);
    expect(report.sessions.length).toBe(2);
    expect(report.events_by_category.info).toBe(2);
    expect(report.events_by_category.migration).toBe(1);
    expect(report.events_by_category.regression).toBe(1);
    expect(report.events_by_name["subagent.dispatched"]).toBe(1);
    expect(report.events_by_name["schema.legacy_config_found"]).toBe(1);
    expect(report.health.sessions_total).toBe(2);
    expect(report.health.sessions_with_heartbeat).toBe(1);
  });

  it("aggregateStatus filters to a single sessionId when requested", () => {
    fs.mkdirSync(logDir, { recursive: true });
    const fileA = path.join(logDir, "session-a.ndjson");
    const fileB = path.join(logDir, "session-b.ndjson");
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      fileA,
      JSON.stringify({
        ts: nowIso,
        session_id: "session-a",
        event: "subagent.dispatched",
        category: "info",
        subject: "subagent:worker",
      }) + "\n",
    );
    fs.writeFileSync(
      fileB,
      JSON.stringify({
        ts: nowIso,
        session_id: "session-b",
        event: "subagent.completed",
        category: "info",
        subject: "subagent:worker",
      }) + "\n",
    );
    const report = aggregateStatus({ sessionId: "session-a" });
    expect(report.sessions.length).toBe(1);
    expect(report.events_by_name["subagent.dispatched"]).toBe(1);
    expect(report.events_by_name["subagent.completed"]).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // Smoke: every emitted event carries the envelope
  // -------------------------------------------------------------------------
  it("populates ts, session_id, event, category, subject envelope", () => {
    emitEvent("bootstrap.injected", {
      subject: "extension:bootstrap",
      bootstrap_content_sha256: "a".repeat(64),
      injection_point: "before_agent_start",
      pi_version: "3.0.0",
    });
    const sessionFile = path.join(logDir, "test-session.ndjson");
    const events = readEventsFromFile(sessionFile);
    expect(events.length).toBe(1);
    const ev = events[0]!;
    expect(ev.event).toBe("bootstrap.injected");
    expect(ev.category).toBe("info");
    expect(ev.session_id).toBe("test-session");
    expect(ev.subject).toBe("extension:bootstrap");
    expect(typeof ev.ts).toBe("string");
  });
});
