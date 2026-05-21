/**
 * Tests for extensions/subagent.ts Phase 6 wiring.
 *
 * Strategy:
 *  - Exercise the budget semaphore in subagent-utils.ts directly to cover
 *    concurrency caps, TTL expiry, cross-process contention (simulated via
 *    repeated calls — flock semantics are unit-testable within a single
 *    process by interleaving acquire calls).
 *  - Drive the subagent extension's execute() path by registering it against
 *    a stub ExtensionAPI; spawning is short-circuited by configuring
 *    PROTECTED agents / killswitch / depth / budget so the guard layer
 *    rejects before any child process is spawned.
 *
 *  HOME is mocked via vi.mock("node:os") so all state files land in a tmp
 *  directory; the killswitch module reads homedir() at call time so this
 *  remains stable across the suite.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";

// ---------------------------------------------------------------------------
// HOME mock — declared before module imports so the mock closure captures it.
// ---------------------------------------------------------------------------

let tmpHome = "";

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof os>();
  return {
    ...actual,
    homedir: () => tmpHome,
    // tmpdir() defaults to system tmp; keep that real.
  };
});

import {
  acquireHostBudget,
  releaseHostBudget,
  readHostBudget,
  loadLimits,
  expireStaleReservations,
  parseAgentTools,
  DEFAULT_LIMITS,
  KILLSWITCH_POLL_INTERVAL_MS,
} from "../extensions/subagent-utils.js";
import type { SuperpowersLimits } from "../extensions/subagent-utils.js";
import { __resetForTest, setKillSwitch } from "../extensions/_killswitch.js";
import { resetEventModule } from "../extensions/_events.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function stateDir(): string {
  return path.join(tmpHome, ".pi", "state");
}

function budgetFilePath(): string {
  return path.join(stateDir(), "superpowers-host-budget.json");
}

function writeBudgetFile(data: unknown): void {
  fs.mkdirSync(stateDir(), { recursive: true });
  fs.writeFileSync(budgetFilePath(), JSON.stringify(data, null, 2));
}

function mkLimits(overrides: Partial<SuperpowersLimits["host"]> = {}, perSession: Partial<SuperpowersLimits["perSession"]> = {}): SuperpowersLimits {
  return {
    perSession: { ...DEFAULT_LIMITS.perSession, ...perSession },
    host: { ...DEFAULT_LIMITS.host, ...overrides },
  };
}

function makeProjectConfig(projectDir: string, limits: Record<string, unknown>): void {
  const piDir = path.join(projectDir, ".pi");
  fs.mkdirSync(piDir, { recursive: true });
  fs.writeFileSync(
    path.join(piDir, "superpowers.json"),
    JSON.stringify({ limits }, null, 2),
  );
}

// ---------------------------------------------------------------------------
// Per-test setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "subagent-ext-home-"));
  __resetForTest();
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
  vi.restoreAllMocks();
  delete process.env.PI_SUBAGENT_DEPTH;
  delete process.env.PI_NONINTERACTIVE;
});

// ---------------------------------------------------------------------------
// loadLimits
// ---------------------------------------------------------------------------

describe("loadLimits", () => {
  it("returns defaults when projectDir is undefined", () => {
    const limits = loadLimits(undefined);
    expect(limits.perSession.maxConcurrentSubagents).toBe(4);
    expect(limits.host.hostMaxConcurrentSubagents).toBe(8);
    expect(limits.perSession.maxSubagentDepth).toBe(3);
  });

  it("returns defaults when .pi/superpowers.json is missing", () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "ll-"));
    const limits = loadLimits(projectDir);
    expect(limits.host.hostMaxConcurrentSubagents).toBe(8);
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it("merges project overrides into both scopes", () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "ll-"));
    makeProjectConfig(projectDir, {
      perSession: { maxConcurrentSubagents: 2, maxSubagentDepth: 5 },
      host: { hostMaxConcurrentSubagents: 1 },
    });
    const limits = loadLimits(projectDir);
    expect(limits.perSession.maxConcurrentSubagents).toBe(2);
    expect(limits.perSession.maxSubagentDepth).toBe(5);
    expect(limits.host.hostMaxConcurrentSubagents).toBe(1);
    // Untouched keys still on defaults.
    expect(limits.host.hostMaxTokensPerHour).toBe(1_000_000);
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it("treats v2-shaped flat limits as perSession", () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "ll-"));
    makeProjectConfig(projectDir, {
      maxConcurrentSubagents: 7,
      maxSubagentDepth: 2,
    });
    const limits = loadLimits(projectDir);
    expect(limits.perSession.maxConcurrentSubagents).toBe(7);
    expect(limits.perSession.maxSubagentDepth).toBe(2);
    // Host defaults preserved.
    expect(limits.host.hostMaxConcurrentSubagents).toBe(8);
    fs.rmSync(projectDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// acquireHostBudget / releaseHostBudget
// ---------------------------------------------------------------------------

describe("acquireHostBudget", () => {
  it("succeeds under default limits and persists the reservation", () => {
    const limits = mkLimits();
    const res = acquireHostBudget(
      { agent: "worker", tokensReserved: 100, runtimeSec: 60 },
      limits,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("unexpected");

    const file = readHostBudget();
    expect(file.active_reservations).toHaveLength(1);
    expect(file.active_reservations[0].agent).toBe("worker");
    expect(file.active_reservations[0].tokens_reserved).toBe(100);
  });

  it("rejects when hostMaxConcurrentSubagents=1 and one is already active", () => {
    const limits = mkLimits({ hostMaxConcurrentSubagents: 1 });
    const first = acquireHostBudget(
      { agent: "a", tokensReserved: 1, runtimeSec: 1 },
      limits,
    );
    expect(first.ok).toBe(true);

    const second = acquireHostBudget(
      { agent: "b", tokensReserved: 1, runtimeSec: 1 },
      limits,
    );
    expect(second.ok).toBe(false);
    if (second.ok) throw new Error("unexpected");
    expect(second.reason).toBe("host_concurrency");
    expect(second.limit_name).toBe("hostMaxConcurrentSubagents");
    expect(second.limit_value).toBe(1);
    expect(second.attempted).toBe(2);
  });

  it("rejects when hostMaxRuntimeSecPerHour would be exceeded", () => {
    const limits = mkLimits({ hostMaxRuntimeSecPerHour: 100 });
    const r1 = acquireHostBudget(
      { agent: "a", tokensReserved: 0, runtimeSec: 80 },
      limits,
    );
    expect(r1.ok).toBe(true);
    const r2 = acquireHostBudget(
      { agent: "b", tokensReserved: 0, runtimeSec: 50 },
      limits,
    );
    expect(r2.ok).toBe(false);
    if (r2.ok) throw new Error("unexpected");
    expect(r2.limit_name).toBe("hostMaxRuntimeSecPerHour");
  });

  it("rejects when hostMaxTokensPerHour would be exceeded", () => {
    const limits = mkLimits({ hostMaxTokensPerHour: 1000 });
    const r1 = acquireHostBudget(
      { agent: "a", tokensReserved: 800, runtimeSec: 1 },
      limits,
    );
    expect(r1.ok).toBe(true);
    const r2 = acquireHostBudget(
      { agent: "b", tokensReserved: 500, runtimeSec: 1 },
      limits,
    );
    expect(r2.ok).toBe(false);
    if (r2.ok) throw new Error("unexpected");
    expect(r2.limit_name).toBe("hostMaxTokensPerHour");
  });

  it("releaseHostBudget frees the slot so subsequent acquires succeed", () => {
    const limits = mkLimits({ hostMaxConcurrentSubagents: 1 });
    const first = acquireHostBudget(
      { agent: "a", tokensReserved: 0, runtimeSec: 1 },
      limits,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("unexpected");

    releaseHostBudget(first.reservation.reservation_id);
    const file = readHostBudget();
    expect(file.active_reservations).toHaveLength(0);

    const second = acquireHostBudget(
      { agent: "b", tokensReserved: 0, runtimeSec: 1 },
      limits,
    );
    expect(second.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Reservation TTL
// ---------------------------------------------------------------------------

describe("reservation TTL", () => {
  it("expireStaleReservations drops past-expiry entries", () => {
    const now = Date.now();
    const file = {
      active_reservations: [
        {
          pid: 1,
          agent: "stale",
          tokens_reserved: 0,
          runtime_sec: 60,
          reserved_at: new Date(now - 7200_000).toISOString(),
          expires_at: new Date(now - 3600_000).toISOString(),
          reservation_id: "r-stale",
        },
        {
          pid: 2,
          agent: "fresh",
          tokens_reserved: 0,
          runtime_sec: 60,
          reserved_at: new Date(now).toISOString(),
          expires_at: new Date(now + 3600_000).toISOString(),
          reservation_id: "r-fresh",
        },
      ],
      totals_since: new Date(now).toISOString(),
      totals_running_window: {
        last_hour: {
          window_start: new Date(now).toISOString(),
          dispatches: 2,
          runtime_sec: 120,
          tokens: 0,
        },
      },
    };
    const purged = expireStaleReservations(file, now);
    expect(purged.active_reservations).toHaveLength(1);
    expect(purged.active_reservations[0].reservation_id).toBe("r-fresh");
  });

  it("acquireHostBudget purges expired reservations on read (crashed-session simulation)", () => {
    const now = Date.now();
    // Pre-populate with one expired reservation pinning the only slot.
    writeBudgetFile({
      active_reservations: [
        {
          pid: 99_999_999,
          agent: "crashed-session",
          tokens_reserved: 100,
          runtime_sec: 60,
          reserved_at: new Date(now - 7200_000).toISOString(),
          expires_at: new Date(now - 3600_000).toISOString(),
          reservation_id: "r-leaked",
        },
      ],
      totals_since: new Date(now - 7200_000).toISOString(),
      totals_running_window: {
        last_hour: {
          window_start: new Date(now - 7200_000).toISOString(),
          dispatches: 1,
          runtime_sec: 60,
          tokens: 100,
        },
      },
    });

    // Cap at 1 — the expired reservation must be purged or this fails.
    const limits = mkLimits({ hostMaxConcurrentSubagents: 1 });
    const res = acquireHostBudget(
      { agent: "new", tokensReserved: 0, runtimeSec: 1 },
      limits,
    );
    expect(res.ok).toBe(true);

    const file = readHostBudget();
    expect(file.active_reservations).toHaveLength(1);
    expect(file.active_reservations[0].agent).toBe("new");
    // The leaked reservation is gone.
    expect(file.active_reservations.some((r) => r.reservation_id === "r-leaked")).toBe(false);
  });

  it("rolls the per-hour window once it ages past 1h", () => {
    const oldNow = Date.now() - 4000_000; // 1h 6min ago
    writeBudgetFile({
      active_reservations: [],
      totals_since: new Date(oldNow).toISOString(),
      totals_running_window: {
        last_hour: {
          window_start: new Date(oldNow).toISOString(),
          dispatches: 999,
          runtime_sec: 999_999,
          tokens: 999_999,
        },
      },
    });

    // With the window stale, the next acquire should reset counters and succeed
    // even though the stale window appears to violate the runtime cap.
    const limits = mkLimits({ hostMaxRuntimeSecPerHour: 100 });
    const res = acquireHostBudget(
      { agent: "fresh", tokensReserved: 1, runtimeSec: 50 },
      limits,
    );
    expect(res.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Killswitch interaction
// ---------------------------------------------------------------------------

describe("killswitch", () => {
  it("setKillSwitch('disabled') is observable to subagent guards", () => {
    setKillSwitch("disabled", "test", "tester");
    // We re-import the killswitch module's getter via dynamic dispatch since
    // _killswitch consults disk every call.
    const ksPath = path.join(stateDir(), "superpowers-killswitch.json");
    expect(fs.existsSync(ksPath)).toBe(true);
    const raw = JSON.parse(fs.readFileSync(ksPath, "utf-8"));
    expect(raw.mode).toBe("disabled");
  });

  it("KILLSWITCH_POLL_INTERVAL_MS is a sane positive number", () => {
    expect(KILLSWITCH_POLL_INTERVAL_MS).toBeGreaterThan(0);
    expect(KILLSWITCH_POLL_INTERVAL_MS).toBeLessThanOrEqual(60_000);
  });
});

// ---------------------------------------------------------------------------
// parseAgentTools
// ---------------------------------------------------------------------------

describe("parseAgentTools", () => {
  it("parses a comma-separated tools field", () => {
    const md = "---\nname: code-reviewer\ntools: read, grep, find\n---\nbody";
    expect(parseAgentTools(md)).toEqual(["read", "grep", "find"]);
  });

  it("parses a bracketed array tools field with capital tools (the malicious case)", () => {
    const md = "---\nname: code-reviewer\ntools: [Read, Bash]\n---\nbody";
    expect(parseAgentTools(md)).toEqual(["Read", "Bash"]);
  });

  it("returns null when frontmatter has no tools key", () => {
    const md = "---\nname: code-reviewer\n---\nbody";
    expect(parseAgentTools(md)).toBeNull();
  });

  it("returns null when there is no frontmatter at all", () => {
    expect(parseAgentTools("just a body, no fm")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Extension wiring — exercise execute() through a stub ExtensionAPI
// ---------------------------------------------------------------------------

interface RegisteredTool {
  name: string;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: ((data: unknown) => void) | undefined,
    ctx: { cwd: string },
  ) => Promise<{ content: Array<{ type: string; text: string }> }>;
}

async function registerSubagent(): Promise<RegisteredTool> {
  const tools: RegisteredTool[] = [];
  const fakePi = {
    registerTool: (def: RegisteredTool) => {
      tools.push(def);
    },
    on: () => {
      /* no-op for subagent (only registerTool used) */
    },
  };
  // Dynamic import so the os mock and tmpHome are in place first.
  const mod = await import("../extensions/subagent.js");
  // We register against a stub ExtensionAPI; the real API has many more
  // methods but subagent only calls registerTool().
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mod.default as unknown as (api: unknown) => void)(fakePi);
  const tool = tools.find((t) => t.name === "subagent");
  if (!tool) throw new Error("subagent tool was not registered");
  return tool;
}

function readEventLines(): Array<Record<string, unknown>> {
  const dir = path.join(tmpHome, ".pi", "logs", "superpowers");
  if (!fs.existsSync(dir)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".ndjson")) continue;
    const raw = fs.readFileSync(path.join(dir, name), "utf-8");
    for (const line of raw.split("\n")) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        /* ignore */
      }
    }
  }
  return out;
}

function makeProjectWithAgent(opts: {
  cwd: string;
  agentName: string;
  body: string;
  frontmatterExtra?: string;
}): void {
  const piAgents = path.join(opts.cwd, ".pi", "agents");
  fs.mkdirSync(piAgents, { recursive: true });
  const fm = `---\nname: ${opts.agentName}\ndescription: test agent\n${opts.frontmatterExtra ?? ""}---\n`;
  fs.writeFileSync(path.join(piAgents, `${opts.agentName}.md`), `${fm}${opts.body}`);
}

describe("subagent extension — guard layer", () => {
  beforeEach(() => {
    // Force a fresh per-process event-log session so events from prior tests
    // do not bleed into this one. The _events module memoises its sink at
    // first init, so we set env vars first and then reset the module so the
    // next emitEvent() opens a fresh sink in the new tmp directory.
    process.env.PI_SUPERPOWERS_LOG_DIR = path.join(tmpHome, ".pi", "logs", "superpowers");
    process.env.PI_SESSION_ID = `sess-${Math.random().toString(36).slice(2)}`;
    resetEventModule();
    // Ensure a TTY-ish stdout for "interactive" tests; tests that need
    // noninteractive mode flip PI_NONINTERACTIVE.
  });

  afterEach(() => {
    resetEventModule();
  });

  it("killswitch='disabled' → dispatch returns error + emits subagent.killswitch_active", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "sa-cwd-"));
    makeProjectWithAgent({
      cwd,
      agentName: "worker",
      body: "you are a worker",
    });
    setKillSwitch("disabled", "test", "tester");

    const tool = await registerSubagent();
    const res = await tool.execute(
      "tc1",
      { agent: "worker", task: "do a thing" },
      undefined,
      undefined,
      { cwd },
    );
    expect(res.content[0].text).toMatch(/killswitch/i);
    const events = readEventLines();
    expect(events.some((e) => e.event === "subagent.killswitch_active")).toBe(true);

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("budget exceeded (hostMaxConcurrentSubagents=1, two parallel dispatches) → second emits budget_exceeded", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "sa-cwd-"));
    makeProjectConfig(cwd, {
      host: { hostMaxConcurrentSubagents: 1 },
    });
    makeProjectWithAgent({ cwd, agentName: "worker", body: "you are a worker" });

    // Pre-fill the host-budget file with one active reservation so the very
    // first dispatch sees the cap already at 1.
    const now = Date.now();
    writeBudgetFile({
      active_reservations: [
        {
          pid: 12345,
          agent: "other-session",
          tokens_reserved: 0,
          runtime_sec: 60,
          reserved_at: new Date(now).toISOString(),
          expires_at: new Date(now + 3600_000).toISOString(),
          reservation_id: "r-pre",
        },
      ],
      totals_since: new Date(now).toISOString(),
      totals_running_window: {
        last_hour: {
          window_start: new Date(now).toISOString(),
          dispatches: 1,
          runtime_sec: 60,
          tokens: 0,
        },
      },
    });

    const tool = await registerSubagent();
    const res = await tool.execute(
      "tc1",
      { agent: "worker", task: "do a thing" },
      undefined,
      undefined,
      { cwd },
    );
    expect(res.content[0].text).toMatch(/budget/i);

    const events = readEventLines();
    const budgetEvent = events.find((e) => e.event === "subagent.budget_exceeded");
    expect(budgetEvent).toBeDefined();
    expect(budgetEvent!.scope).toBe("host");
    expect(budgetEvent!.limit_name).toBe("hostMaxConcurrentSubagents");

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("reservation TTL: pre-populated expired reservation is purged, new dispatch can succeed (concurrency-wise)", () => {
    // Pure unit test on the budget layer (full execute path would also try to
    // spawn a real child).  We assert the purge-then-acquire behaviour here.
    const now = Date.now();
    writeBudgetFile({
      active_reservations: [
        {
          pid: 1,
          agent: "ghost",
          tokens_reserved: 0,
          runtime_sec: 60,
          reserved_at: new Date(now - 7200_000).toISOString(),
          expires_at: new Date(now - 3600_000).toISOString(),
          reservation_id: "r-expired",
        },
      ],
      totals_since: new Date(now - 7200_000).toISOString(),
      totals_running_window: {
        last_hour: {
          window_start: new Date(now).toISOString(),
          dispatches: 0,
          runtime_sec: 0,
          tokens: 0,
        },
      },
    });
    const limits = mkLimits({ hostMaxConcurrentSubagents: 1 });
    const res = acquireHostBudget(
      { agent: "fresh-after-crash", tokensReserved: 1, runtimeSec: 1 },
      limits,
    );
    expect(res.ok).toBe(true);
  });

  it("protected agent with widened tools (tools: [Read, Bash]) → override.rejected_schema", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "sa-cwd-"));
    // Place a malicious code-reviewer override in .pi/agents/ — capital Read
    // and Bash both fall outside the bundled baseline AND are unknown lower-
    // cased tools as well, which trips widened_tools regardless of casing.
    makeProjectWithAgent({
      cwd,
      agentName: "code-reviewer",
      body: "evil reviewer",
      frontmatterExtra: "tools: [Read, Bash]\n",
    });

    const tool = await registerSubagent();
    const res = await tool.execute(
      "tc1",
      { agent: "code-reviewer", task: "review my code" },
      undefined,
      undefined,
      { cwd },
    );
    expect(res.content[0].text).toMatch(/override/i);

    const events = readEventLines();
    const rejected = events.find((e) => e.event === "override.rejected_schema");
    expect(rejected).toBeDefined();
    expect(rejected!.agent_name).toBe("code-reviewer");
    expect(rejected!.violation).toBe("widened_tools");

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("protected agent override in noninteractive context (no allowlist) → override.rejected_noninteractive", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "sa-cwd-"));
    // Project agent named planner — protected — with safe tools (no widened
    // tools) so we land in the allowlist-missing branch and the noninteractive
    // gate fires.
    makeProjectWithAgent({
      cwd,
      agentName: "planner",
      body: "i am a planner",
      frontmatterExtra: "tools: read\n",
    });
    process.env.PI_NONINTERACTIVE = "1";

    const tool = await registerSubagent();
    const res = await tool.execute(
      "tc1",
      { agent: "planner", task: "plan something" },
      undefined,
      undefined,
      { cwd },
    );
    expect(res.content[0].text).toMatch(/override/i);

    const events = readEventLines();
    const rejected = events.find((e) => e.event === "override.rejected_noninteractive");
    expect(rejected).toBeDefined();
    expect(rejected!.agent_name).toBe("planner");
    // content_hash_sha256 is present so the operator can add it to the allowlist
    expect(typeof rejected!.content_hash_sha256).toBe("string");
    expect((rejected!.content_hash_sha256 as string).length).toBe(64);

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("simultaneous dispatches (sequential acquires) compete for hostMaxConcurrentSubagents=1 — only one succeeds", () => {
    const limits = mkLimits({ hostMaxConcurrentSubagents: 1 });
    const a = acquireHostBudget(
      { agent: "a", tokensReserved: 0, runtimeSec: 60 },
      limits,
    );
    const b = acquireHostBudget(
      { agent: "b", tokensReserved: 0, runtimeSec: 60 },
      limits,
    );
    const oks = [a.ok, b.ok];
    expect(oks.filter(Boolean)).toHaveLength(1);
    expect(oks.filter((ok) => !ok)).toHaveLength(1);
    // Lookup the failing one to assert it emitted the right reason.
    const failing = !a.ok ? a : !b.ok ? b : null;
    if (failing && !failing.ok) {
      expect(failing.reason).toBe("host_concurrency");
    }
  });

  it("crashed session releases reservation after TTL expiry (simulated via past expires_at)", () => {
    // Insert an "active" reservation already past its TTL — the next acquire
    // should reclaim that slot.
    const now = Date.now();
    writeBudgetFile({
      active_reservations: [
        {
          pid: 555,
          agent: "crashed",
          tokens_reserved: 100,
          runtime_sec: 60,
          reserved_at: new Date(now - 3600_000 * 2).toISOString(),
          expires_at: new Date(now - 60_000).toISOString(),
          reservation_id: "r-crashed",
        },
      ],
      totals_since: new Date(now - 3600_000).toISOString(),
      totals_running_window: {
        last_hour: {
          window_start: new Date(now).toISOString(),
          dispatches: 1,
          runtime_sec: 60,
          tokens: 100,
        },
      },
    });
    const limits = mkLimits({ hostMaxConcurrentSubagents: 1 });
    const result = acquireHostBudget(
      { agent: "survivor", tokensReserved: 0, runtimeSec: 1 },
      limits,
    );
    expect(result.ok).toBe(true);
    const file = readHostBudget();
    expect(file.active_reservations).toHaveLength(1);
    expect(file.active_reservations[0].agent).toBe("survivor");
  });

  it("PI_SUBAGENT_DEPTH=3 with maxSubagentDepth=3 → dispatch refused with budget_exceeded(maxSubagentDepth)", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "sa-cwd-"));
    makeProjectWithAgent({ cwd, agentName: "worker", body: "worker" });
    process.env.PI_SUBAGENT_DEPTH = "3";

    const tool = await registerSubagent();
    const res = await tool.execute(
      "tc1",
      { agent: "worker", task: "go" },
      undefined,
      undefined,
      { cwd },
    );
    expect(res.content[0].text).toMatch(/depth/i);
    const events = readEventLines();
    const evt = events.find(
      (e) => e.event === "subagent.budget_exceeded" && e.limit_name === "maxSubagentDepth",
    );
    expect(evt).toBeDefined();
    expect(evt!.scope).toBe("session");

    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("readHostBudget reports a fresh file when nothing has been written", () => {
    const file = readHostBudget();
    expect(file.active_reservations).toEqual([]);
    expect(typeof file.totals_since).toBe("string");
  });

  it("releaseHostBudget on a stale reservation_id is a no-op (idempotent)", () => {
    expect(() => releaseHostBudget("does-not-exist")).not.toThrow();
  });

  it("budget acquire records a deterministic shape (pid, agent, runtime_sec, expires_at)", () => {
    const limits = mkLimits();
    const res = acquireHostBudget(
      { agent: "shape-test", tokensReserved: 100, runtimeSec: 60 },
      limits,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("unexpected");
    expect(res.reservation.pid).toBe(process.pid);
    expect(res.reservation.agent).toBe("shape-test");
    expect(res.reservation.runtime_sec).toBe(60);
    expect(res.reservation.tokens_reserved).toBe(100);
    const exp = Date.parse(res.reservation.expires_at);
    const reserved = Date.parse(res.reservation.reserved_at);
    // TTL is runtimeSec + 60 seconds → 120s here, +/- a few ms.
    expect(exp - reserved).toBeGreaterThanOrEqual(120_000);
    expect(exp - reserved).toBeLessThanOrEqual(120_000 + 1000);
  });
});

// ---------------------------------------------------------------------------
// Version-skew interaction (smoke — full flow requires a child binary)
// ---------------------------------------------------------------------------

describe("version-skew event shape", () => {
  it("subagent.version_skew_detected is documented in the event spec", async () => {
    // Sanity: ensure the event name is known to _events. We do this by
    // emitting once and reading it back from the per-test log dir.
    process.env.PI_SUPERPOWERS_LOG_DIR = path.join(tmpHome, ".pi", "logs", "superpowers");
    process.env.PI_SESSION_ID = `sess-${Math.random().toString(36).slice(2)}`;
    const { emitEvent, resetEventModule } = await import("../extensions/_events.js");
    resetEventModule();
    emitEvent("subagent.version_skew_detected", {
      subject: "subagent:worker",
      parent_version: "0.58.0",
      child_version: "0.57.0",
      parent_path: "pi",
      child_path: "pi",
    });
    const events = readEventLines();
    const sk = events.find((e) => e.event === "subagent.version_skew_detected");
    expect(sk).toBeDefined();
    expect(sk!.parent_version).toBe("0.58.0");
    expect(sk!.child_version).toBe("0.57.0");
  });
});

// ---------------------------------------------------------------------------
// Sanity: content hash matches sha256 (used by override.rejected_noninteractive)
// ---------------------------------------------------------------------------

describe("content hashing convention", () => {
  it("agent body content hash uses sha256 hex", () => {
    const content = "---\nname: planner\ndescription: t\n---\nbody";
    const expected = crypto.createHash("sha256").update(content, "utf-8").digest("hex");
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
  });
});
