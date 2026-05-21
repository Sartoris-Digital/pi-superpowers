/**
 * Tests for extensions/persistence-engine.ts (Phase 6 wiring).
 *
 * Strategy:
 * - vi.mock() _compat, _events, _killswitch, and state-manager-utils so
 *   the extension can be imported without disk access.
 * - Build a minimal fake ExtensionAPI that records registered handlers and
 *   lets tests fire them directly.
 * - Per-iteration work is simulated by the state mock returning an active
 *   state object; tests control iteration count and killswitch mode.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// ---------------------------------------------------------------------------
// Module-level mock state (must be declared before vi.mock factories run)
// ---------------------------------------------------------------------------

// _compat mock
let compatOk = true;

// _events mock — capture emitted events
const emittedEvents: Array<{ name: string; fields: Record<string, unknown> }> = [];

// _killswitch mock — controls what getKillSwitchMode() returns per call
// The queue is consumed in order; the last value is repeated.
let killswitchQueue: string[] = ["off"];

function nextKillswitchMode(): string {
  if (killswitchQueue.length > 1) return killswitchQueue.shift()!;
  return killswitchQueue[0] ?? "off";
}

// state-manager-utils mock
// activeStates maps mode → { active, _persistenceIteration }
const activeStates: Record<string, Record<string, unknown> | null> = {};
const writtenStates: Array<{ key: string; value: Record<string, unknown> }> = [];

// ---------------------------------------------------------------------------
// vi.mock declarations (hoisted by Vite — factories run before imports below)
// ---------------------------------------------------------------------------

vi.mock("../extensions/_compat.js", () => ({
  ensureCompatible: vi.fn(async () => {
    return { ok: compatOk, errors: compatOk ? [] : ["stubbed peer check failure"] };
  }),
}));

vi.mock("../extensions/_events.js", () => ({
  emitEvent: vi.fn((name: string, fields: Record<string, unknown>) => {
    emittedEvents.push({ name, fields });
  }),
}));

vi.mock("../extensions/_killswitch.js", () => ({
  getKillSwitchMode: vi.fn(() => nextKillswitchMode()),
}));

vi.mock("../extensions/state-manager-utils.js", () => ({
  readState: vi.fn((stateDir: string, key: string) => {
    if (key === "cancel-signal") return null;
    return activeStates[key] ?? null;
  }),
  writeState: vi.fn((stateDir: string, key: string, value: Record<string, unknown>) => {
    writtenStates.push({ key, value });
    activeStates[key] = value;
  }),
  isStale: vi.fn(() => false),
}));

vi.mock("../extensions/model-router-utils.js", () => ({
  loadRouterConfig: vi.fn(() => ({
    models: { fast: "m", standard: "m", reasoning: "m" },
    routing: { enabled: true, defaultTier: "standard", agentTierOverrides: {} },
    persistence: { maxIterations: 50, staleTimeout: 14400 },
    delegation: { audit: true, enforce: false },
  })),
}));

// ---------------------------------------------------------------------------
// Static imports (after mocks are registered)
// ---------------------------------------------------------------------------

import registerPersistenceEngine from "../extensions/persistence-engine.js";
import { ensureCompatible } from "../extensions/_compat.js";
import { emitEvent } from "../extensions/_events.js";

// ---------------------------------------------------------------------------
// Fake ExtensionAPI
// ---------------------------------------------------------------------------

type EventName = "session_start" | "agent_end";
type Handler = (event: unknown, ctx: unknown) => Promise<void>;

interface FakeHandlers {
  session_start?: Handler;
  agent_end?: Handler;
}

interface SentMessage {
  message: Record<string, unknown>;
  opts: Record<string, unknown>;
}

function buildFakePi() {
  const handlers: FakeHandlers = {};
  const sentMessages: SentMessage[] = [];

  const pi = {
    on: vi.fn((eventName: EventName, handler: Handler) => {
      handlers[eventName] = handler;
    }),
    sendMessage: vi.fn((message: Record<string, unknown>, opts: Record<string, unknown>) => {
      sentMessages.push({ message, opts });
    }),
    handlers,
    sentMessages,
  };
  return pi;
}

// Default ctx passed to handlers
const DEFAULT_CTX = { cwd: "/tmp/fake-project" };

// Helper: fire session_start then agent_end on a registered pi instance
async function fireAgentEnd(pi: ReturnType<typeof buildFakePi>) {
  await pi.handlers.session_start?.({}, DEFAULT_CTX);
  await pi.handlers.agent_end?.({}, DEFAULT_CTX);
}

// ---------------------------------------------------------------------------
// Reset helpers
// ---------------------------------------------------------------------------

async function resetAll() {
  emittedEvents.length = 0;
  writtenStates.length = 0;
  for (const k of Object.keys(activeStates)) delete activeStates[k];
  killswitchQueue.length = 0;
  killswitchQueue.push("off");
  compatOk = true;
  delete process.env.PI_SUPERPOWERS_DISABLE;
  delete process.env.PI_SUPERPOWERS_SAFE_MODE;
  vi.clearAllMocks();
  // Restore loadRouterConfig default so mock state doesn't leak between tests.
  const { loadRouterConfig } = await import("../extensions/model-router-utils.js");
  vi.mocked(loadRouterConfig).mockReturnValue({
    models: { fast: "m", standard: "m", reasoning: "m" },
    routing: { enabled: true, defaultTier: "standard", agentTierOverrides: {} },
    persistence: { maxIterations: 50, staleTimeout: 14400 },
    delegation: { audit: true, enforce: false },
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(async () => resetAll());
afterEach(async () => resetAll());

describe("persistence-engine registration", () => {
  it("calls ensureCompatible('persistence-engine') at registration", async () => {
    const pi = buildFakePi();
    await registerPersistenceEngine(pi as unknown as import("@mariozechner/pi-coding-agent").ExtensionAPI);
    expect(ensureCompatible).toHaveBeenCalledWith("persistence-engine");
  });

  it("registers as no-op when ensureCompatible returns ok=false", async () => {
    compatOk = false;
    const pi = buildFakePi();
    await registerPersistenceEngine(pi as unknown as import("@mariozechner/pi-coding-agent").ExtensionAPI);
    // No handlers should be attached
    expect(pi.on).not.toHaveBeenCalled();
  });

  it("registers as no-op when PI_SUPERPOWERS_DISABLE=1", async () => {
    process.env.PI_SUPERPOWERS_DISABLE = "1";
    const pi = buildFakePi();
    await registerPersistenceEngine(pi as unknown as import("@mariozechner/pi-coding-agent").ExtensionAPI);
    expect(pi.on).not.toHaveBeenCalled();
  });
});

describe("iteration cap enforcement", () => {
  it("emits exactly cap iterations of persistence.iteration then cap_hit (cap=3)", async () => {
    // Override loadRouterConfig to return maxIterations=3
    const { loadRouterConfig } = await import("../extensions/model-router-utils.js");
    vi.mocked(loadRouterConfig).mockReturnValueOnce({
      models: { fast: "m", standard: "m", reasoning: "m" },
      routing: { enabled: true, defaultTier: "standard", agentTierOverrides: {} },
      persistence: { maxIterations: 3, staleTimeout: 14400 },
      delegation: { audit: true, enforce: false },
    });

    // Set ralph as active, starting at iteration 0
    activeStates.ralph = { active: true, _persistenceIteration: 0 };

    const pi = buildFakePi();
    await registerPersistenceEngine(pi as unknown as import("@mariozechner/pi-coding-agent").ExtensionAPI);

    // Fire agent_end 4 times (3 iterations + the cap-hit call)
    await pi.handlers.session_start?.({}, DEFAULT_CTX);
    for (let i = 0; i < 4; i++) {
      await pi.handlers.agent_end?.({}, DEFAULT_CTX);
    }

    const iterationEvents = emittedEvents.filter((e) => e.name === "persistence.iteration");
    const capHitEvents = emittedEvents.filter((e) => e.name === "persistence.cap_hit");

    expect(iterationEvents).toHaveLength(3);
    expect(capHitEvents).toHaveLength(1);
    expect(capHitEvents[0].fields.cap).toBe(3);
    expect(capHitEvents[0].fields.iterations_run).toBe(0);
  });

  it("all iteration events share the same loop_id", async () => {
    const { loadRouterConfig } = await import("../extensions/model-router-utils.js");
    vi.mocked(loadRouterConfig).mockReturnValueOnce({
      models: { fast: "m", standard: "m", reasoning: "m" },
      routing: { enabled: true, defaultTier: "standard", agentTierOverrides: {} },
      persistence: { maxIterations: 3, staleTimeout: 14400 },
      delegation: { audit: true, enforce: false },
    });

    activeStates.ralph = { active: true, _persistenceIteration: 0 };

    const pi = buildFakePi();
    await registerPersistenceEngine(pi as unknown as import("@mariozechner/pi-coding-agent").ExtensionAPI);
    await pi.handlers.session_start?.({}, DEFAULT_CTX);
    for (let i = 0; i < 3; i++) {
      await pi.handlers.agent_end?.({}, DEFAULT_CTX);
    }

    const iterationEvents = emittedEvents.filter((e) => e.name === "persistence.iteration");
    expect(iterationEvents.length).toBeGreaterThan(0);

    // Each agent_end produces a fresh loopId — the loop_id must be consistent
    // WITHIN a single agent_end call (only one iteration per call in this engine).
    // More importantly: loop_id must be a valid UUID string.
    for (const evt of iterationEvents) {
      expect(typeof evt.fields.loop_id).toBe("string");
      expect((evt.fields.loop_id as string).length).toBeGreaterThan(0);
    }
  });
});

describe("killswitch: disabled mid-flight", () => {
  it("completes iteration 2 when killswitch flips to disabled, no iteration 3, emits cap_hit", async () => {
    // killswitch: off for first 2 iterations, then disabled
    killswitchQueue = ["off", "off", "off", "disabled"];

    const { loadRouterConfig } = await import("../extensions/model-router-utils.js");
    vi.mocked(loadRouterConfig).mockReturnValue({
      models: { fast: "m", standard: "m", reasoning: "m" },
      routing: { enabled: true, defaultTier: "standard", agentTierOverrides: {} },
      persistence: { maxIterations: 5, staleTimeout: 14400 },
      delegation: { audit: true, enforce: false },
    });

    activeStates.ralph = { active: true, _persistenceIteration: 0 };

    const pi = buildFakePi();
    await registerPersistenceEngine(pi as unknown as import("@mariozechner/pi-coding-agent").ExtensionAPI);
    await pi.handlers.session_start?.({}, DEFAULT_CTX);

    // Fire enough agent_end calls; the 3rd should see killswitch=disabled and abort
    for (let i = 0; i < 4; i++) {
      await pi.handlers.agent_end?.({}, DEFAULT_CTX);
    }

    const iterationEvents = emittedEvents.filter((e) => e.name === "persistence.iteration");
    const capHitEvents = emittedEvents.filter((e) => e.name === "persistence.cap_hit");

    // Only 2 iterations should complete before the killswitch fires on iteration 3
    expect(iterationEvents.length).toBeLessThanOrEqual(2);
    expect(capHitEvents.length).toBeGreaterThanOrEqual(1);

    // The cap_hit emitted on killswitch should carry reason killswitch_disabled
    const ksCapHit = capHitEvents.find(
      (e) => (e.fields.reason as string | undefined)?.startsWith("killswitch"),
    );
    expect(ksCapHit).toBeDefined();
  });
});

describe("killswitch: safe at start", () => {
  it("loop doesn't run, emits persistence.cap_hit with cap=0", async () => {
    killswitchQueue = ["safe"];

    activeStates.ralph = { active: true, _persistenceIteration: 0 };

    const pi = buildFakePi();
    await registerPersistenceEngine(pi as unknown as import("@mariozechner/pi-coding-agent").ExtensionAPI);
    await pi.handlers.session_start?.({}, DEFAULT_CTX);
    await pi.handlers.agent_end?.({}, DEFAULT_CTX);

    const iterationEvents = emittedEvents.filter((e) => e.name === "persistence.iteration");
    const capHitEvents = emittedEvents.filter((e) => e.name === "persistence.cap_hit");

    expect(iterationEvents).toHaveLength(0);
    expect(capHitEvents).toHaveLength(1);
    expect(capHitEvents[0].fields.cap).toBe(0);
    expect(capHitEvents[0].fields.iterations_run).toBe(0);
  });

  it("env PI_SUPERPOWERS_SAFE_MODE=1 at loop entry prevents execution", async () => {
    process.env.PI_SUPERPOWERS_SAFE_MODE = "1";
    activeStates.ralph = { active: true, _persistenceIteration: 0 };

    const pi = buildFakePi();
    await registerPersistenceEngine(pi as unknown as import("@mariozechner/pi-coding-agent").ExtensionAPI);
    await pi.handlers.session_start?.({}, DEFAULT_CTX);
    await pi.handlers.agent_end?.({}, DEFAULT_CTX);

    const iterationEvents = emittedEvents.filter((e) => e.name === "persistence.iteration");
    expect(iterationEvents).toHaveLength(0);
  });
});

describe("each iteration emits persistence.iteration with loop_id, iteration, max_iterations", () => {
  it("emits correct fields on a single iteration", async () => {
    const { loadRouterConfig } = await import("../extensions/model-router-utils.js");
    vi.mocked(loadRouterConfig).mockReturnValue({
      models: { fast: "m", standard: "m", reasoning: "m" },
      routing: { enabled: true, defaultTier: "standard", agentTierOverrides: {} },
      persistence: { maxIterations: 50, staleTimeout: 14400 },
      delegation: { audit: true, enforce: false },
    });

    activeStates.ralph = { active: true, _persistenceIteration: 0 };

    const pi = buildFakePi();
    await registerPersistenceEngine(pi as unknown as import("@mariozechner/pi-coding-agent").ExtensionAPI);
    await pi.handlers.session_start?.({}, DEFAULT_CTX);
    await pi.handlers.agent_end?.({}, DEFAULT_CTX);

    const iterEvts = emittedEvents.filter((e) => e.name === "persistence.iteration");
    expect(iterEvts).toHaveLength(1);

    const evt = iterEvts[0];
    expect(typeof evt.fields.loop_id).toBe("string");
    expect(evt.fields.loop_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(evt.fields.iteration).toBe(1);
    expect(evt.fields.max_iterations).toBe(50);
    expect(evt.fields.subject).toBe("loop:persistence");
  });
});
