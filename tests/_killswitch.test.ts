/**
 * Tests for extensions/_killswitch.ts
 *
 * State isolation strategy:
 * - os.homedir() is mocked via vi.mock to return a per-test temp directory.
 * - The module is imported statically (Vite doesn't support query-string
 *   dynamic imports); module-level memos (session ID, mutation queue) are
 *   reset between tests via __resetForTest() which we expose below.
 * - Each test gets a fresh tmpHome assigned in beforeEach; the mock reads
 *   the current value of `tmpHome` at call time.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawn } from "node:child_process";

// ---------------------------------------------------------------------------
// tmpHome must be declared before vi.mock so the factory closure captures it.
// ---------------------------------------------------------------------------
let tmpHome = "";

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof os>();
  return {
    ...actual,
    homedir: () => tmpHome,
  };
});

// Static import — after mock is registered.
import {
  getKillSwitchMode,
  isKillSwitchActive,
  getKillSwitchDetails,
  setKillSwitch,
  clearKillSwitch,
  trackChildPid,
  untrackChildPid,
  getTrackedChildren,
  clearTrackedChildren,
  terminateTrackedChildren,
  __resetForTest,
} from "../extensions/_killswitch.js";

// ---------------------------------------------------------------------------
// Per-test setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ks-test-home-"));
  __resetForTest();
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function stateDir(): string {
  return path.join(tmpHome, ".pi", "state");
}

function ksPath(): string {
  return path.join(stateDir(), "superpowers-killswitch.json");
}

function writeKs(content: string): void {
  fs.mkdirSync(stateDir(), { recursive: true });
  fs.writeFileSync(ksPath(), content, "utf-8");
}

// ---------------------------------------------------------------------------
// getKillSwitchMode
// ---------------------------------------------------------------------------

describe("getKillSwitchMode", () => {
  it("returns 'off' when file is missing", () => {
    expect(getKillSwitchMode()).toBe("off");
  });

  it("returns 'safe' after setKillSwitch('safe')", () => {
    setKillSwitch("safe", "test reason", "tester");
    expect(getKillSwitchMode()).toBe("safe");
  });

  it("returns 'disabled' after setKillSwitch('disabled')", () => {
    setKillSwitch("disabled", "full stop", "ops");
    expect(getKillSwitchMode()).toBe("disabled");
  });

  it("returns 'off' after clearKillSwitch()", () => {
    setKillSwitch("disabled", "testing", "tester");
    clearKillSwitch();
    expect(getKillSwitchMode()).toBe("off");
  });

  it("returns 'off' and emits stderr warning for malformed JSON", () => {
    writeKs("{ not valid json !!!");
    const chunks: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    expect(getKillSwitchMode()).toBe("off");
    expect(chunks.some((s) => s.includes("malformed"))).toBe(true);
  });

  it("returns 'off' and emits warning when schema is wrong (bad mode value)", () => {
    writeKs(JSON.stringify({ mode: "INVALID", set_at: "x", reason: "y", set_by: "z" }));
    const chunks: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    expect(getKillSwitchMode()).toBe("off");
    expect(chunks.some((s) => s.includes("malformed"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// isKillSwitchActive
// ---------------------------------------------------------------------------

describe("isKillSwitchActive", () => {
  it("returns false when mode is 'off'", () => {
    expect(isKillSwitchActive()).toBe(false);
  });

  it("returns true when mode is 'disabled'", () => {
    setKillSwitch("disabled", "test", "tester");
    expect(isKillSwitchActive()).toBe(true);
  });

  it("returns true when mode is 'safe'", () => {
    setKillSwitch("safe", "test", "tester");
    expect(isKillSwitchActive()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// getKillSwitchDetails
// ---------------------------------------------------------------------------

describe("getKillSwitchDetails", () => {
  it("returns null when file is missing", () => {
    expect(getKillSwitchDetails()).toBeNull();
  });

  it("returns full state after setKillSwitch", () => {
    setKillSwitch("safe", "planned maintenance", "ops-team");
    const details = getKillSwitchDetails();
    expect(details).not.toBeNull();
    expect(details!.mode).toBe("safe");
    expect(details!.reason).toBe("planned maintenance");
    expect(details!.set_by).toBe("ops-team");
    expect(details!.set_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

// ---------------------------------------------------------------------------
// Child PID tracking
// ---------------------------------------------------------------------------

describe("trackChildPid / getTrackedChildren / untrackChildPid", () => {
  it("trackChildPid then getTrackedChildren includes the entry", async () => {
    trackChildPid(12345, "worker");
    await new Promise((r) => setTimeout(r, 50));
    const entry = getTrackedChildren().find((c) => c.pid === 12345);
    expect(entry).toBeDefined();
    expect(entry!.agent).toBe("worker");
    expect(entry!.started_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("untrackChildPid removes the entry", async () => {
    trackChildPid(99001, "scout");
    await new Promise((r) => setTimeout(r, 50));
    expect(getTrackedChildren().find((c) => c.pid === 99001)).toBeDefined();

    untrackChildPid(99001);
    await new Promise((r) => setTimeout(r, 50));
    expect(getTrackedChildren().find((c) => c.pid === 99001)).toBeUndefined();
  });

  it("two rapid trackChildPid calls — both entries appear (concurrent-safe)", async () => {
    trackChildPid(11111, "agent-a");
    trackChildPid(22222, "agent-b");
    await new Promise((r) => setTimeout(r, 100));
    const children = getTrackedChildren();
    expect(children.find((c) => c.pid === 11111)).toBeDefined();
    expect(children.find((c) => c.pid === 22222)).toBeDefined();
  });

  it("duplicate trackChildPid does not create duplicate entries", async () => {
    trackChildPid(55555, "worker");
    trackChildPid(55555, "worker");
    await new Promise((r) => setTimeout(r, 100));
    const matching = getTrackedChildren().filter((c) => c.pid === 55555);
    expect(matching.length).toBe(1);
  });

  it("clearTrackedChildren empties the list", async () => {
    trackChildPid(33333, "worker");
    await new Promise((r) => setTimeout(r, 50));
    clearTrackedChildren();
    expect(getTrackedChildren()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// terminateTrackedChildren
// ---------------------------------------------------------------------------

describe("terminateTrackedChildren", () => {
  it("kills two spawned child processes and returns correct shape/counts", async () => {
    // Spawn two detached long-running children directly (not via shell backgrounding)
    const proc1 = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    const proc2 = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
    // Unref so they don't keep the test process alive
    proc1.unref();
    proc2.unref();

    const pid1 = proc1.pid!;
    const pid2 = proc2.pid!;

    expect(pid1).toBeGreaterThan(0);
    expect(pid2).toBeGreaterThan(0);

    trackChildPid(pid1, "sleeper-1");
    trackChildPid(pid2, "sleeper-2");
    await new Promise((r) => setTimeout(r, 80));

    const result = await terminateTrackedChildren({ signalDelayMs: 200 });

    // Both dead one way or another
    expect(result.terminated + result.killed).toBe(2);
    expect(result.alreadyDead).toBe(0);
    // Shape: all three fields are numbers
    expect(typeof result.terminated).toBe("number");
    expect(typeof result.killed).toBe("number");
    expect(typeof result.alreadyDead).toBe("number");
    // Children file cleaned up
    expect(getTrackedChildren()).toHaveLength(0);
  }, 10_000);

  it("tolerates a PID that is already dead — alreadyDead increments, no exception", async () => {
    const deadPid = 999_999_999; // almost certainly does not exist
    trackChildPid(deadPid, "ghost");
    await new Promise((r) => setTimeout(r, 50));

    const result = await terminateTrackedChildren({ signalDelayMs: 50 });
    expect(result.alreadyDead).toBe(1);
    expect(result.terminated).toBe(0);
    expect(result.killed).toBe(0);
  });
});
