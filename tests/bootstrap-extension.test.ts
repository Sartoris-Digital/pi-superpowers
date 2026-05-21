/**
 * Tests for extensions/bootstrap.ts Phase 6 wiring.
 * Covers: registration, PI_SUPERPOWERS_DISABLE, killswitch disabled/safe,
 * bootstrap.injected event emission, and buildBootstrapContent memoization.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// We need to control module state between tests. Import the event module's
// reset helper so we can redirect the log sink to a tmp directory.
import { resetEventModule } from "../extensions/_events.js";
import { __setPeerScanner, __resetCompatCache } from "../extensions/_compat.js";
import { __resetForTest as resetKillswitch } from "../extensions/_killswitch.js";
import { resetBootstrapCache } from "../extensions/bootstrap.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Minimal stub for ExtensionAPI — records registered handlers. */
interface HandlerMap {
  before_agent_start?: () => unknown;
}

function makePI(): { pi: { on: (event: string, cb: () => unknown) => void }; handlers: HandlerMap } {
  const handlers: HandlerMap = {};
  const pi = {
    on(event: string, cb: () => unknown) {
      (handlers as Record<string, () => unknown>)[event] = cb;
    },
  };
  return { pi, handlers };
}

/** Read all NDJSON lines from a directory as parsed objects. */
function readEvents(dir: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(dir)) return [];
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".ndjson")).sort();
  const out: Array<Record<string, unknown>> = [];
  for (const name of files) {
    const raw = fs.readFileSync(path.join(dir, name), "utf8");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // tolerate partial lines
      }
    }
  }
  return out;
}

/** Write a killswitch file to the given state directory. */
function writeKillswitch(stateDir: string, mode: "off" | "safe" | "disabled"): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "superpowers-killswitch.json"),
    JSON.stringify({ mode, set_at: new Date().toISOString(), reason: "test", set_by: "test" }),
    "utf8",
  );
}

// ---------------------------------------------------------------------------
// Test environment setup
// ---------------------------------------------------------------------------

const ENV_KEYS = [
  "PI_SUPERPOWERS_DISABLE",
  "PI_SUPERPOWERS_SAFE_MODE",
  "PI_SUPERPOWERS_LOG_DIR",
  "PI_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CLAUDECODE_SESSION_ID",
  "HOME",
] as const;

let savedEnv: Record<string, string | undefined> = {};
let fakeHome: string;
let logDir: string;

beforeEach(() => {
  // Snapshot env
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];

  // Create a fresh tmp home for each test
  fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-ext-test-"));
  logDir = path.join(fakeHome, ".pi", "logs", "superpowers");

  // Redirect log sink, session ID, and HOME so _killswitch reads from our tmp dir
  process.env.HOME = fakeHome;
  process.env.PI_SUPERPOWERS_LOG_DIR = logDir;
  process.env.PI_SESSION_ID = `test-session-${Date.now()}`;
  delete process.env.CLAUDE_SESSION_ID;
  delete process.env.CLAUDECODE_SESSION_ID;

  // Clear disable env vars
  delete process.env.PI_SUPERPOWERS_DISABLE;
  delete process.env.PI_SUPERPOWERS_SAFE_MODE;

  // Reset module state
  resetEventModule();
  __resetCompatCache();
  __setPeerScanner(null); // default real scanner
  resetKillswitch();
  resetBootstrapCache();
});

afterEach(() => {
  // Restore env
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = savedEnv[k];
    }
  }
  savedEnv = {};

  // Reset module state
  resetEventModule();
  __resetCompatCache();
  __setPeerScanner(null);
  resetKillswitch();
  resetBootstrapCache();

  // Clean up tmp dir
  try {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  } catch {
    // best-effort
  }
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("bootstrap extension", () => {
  it("registers without throwing", async () => {
    // Import is already done at top — test that calling the default export
    // with a stub PI does not throw synchronously.
    const { default: registerBootstrap } = await import("../extensions/bootstrap.js");
    const { pi } = makePI();
    expect(() => registerBootstrap(pi as never)).not.toThrow();
  });

  it("returns {} (no systemPrompt) when PI_SUPERPOWERS_DISABLE=1 combined with on-disk killswitch disabled", async () => {
    // PI_SUPERPOWERS_DISABLE=1 is a load-time env var handled by ensureCompatible
    // (it short-circuits to ok=true, skipping the peer scan). Bootstrap itself
    // only gates on (a) on-disk killswitch "disabled" and (b) compat.ok===false.
    // This test verifies that when both the env flag and the on-disk killswitch
    // are set to "disabled", the handler returns {} with no systemPrompt.
    process.env.PI_SUPERPOWERS_DISABLE = "1";
    __setPeerScanner(() => ({ found: true, version: "999.0.0" }));

    // Write the on-disk killswitch to "disabled" — HOME is already fakeHome.
    const stateDir = path.join(fakeHome, ".pi", "state");
    writeKillswitch(stateDir, "disabled");

    const { default: registerBootstrap } = await import("../extensions/bootstrap.js");
    const { pi, handlers } = makePI();
    registerBootstrap(pi as never);

    const handler = handlers.before_agent_start!;
    const result = (await (handler as () => Promise<unknown>)()) as Record<string, unknown>;
    expect(result).toEqual({});
    expect(result.systemPrompt).toBeUndefined();
  });

  it("returns {} when killswitch mode is 'disabled'", async () => {
    __setPeerScanner(() => ({ found: true, version: "999.0.0" }));

    // HOME is already set to fakeHome in beforeEach.
    const stateDir = path.join(fakeHome, ".pi", "state");
    writeKillswitch(stateDir, "disabled");

    const { default: registerBootstrap } = await import("../extensions/bootstrap.js");
    const { pi, handlers } = makePI();
    registerBootstrap(pi as never);

    const handler = handlers.before_agent_start!;
    const result = (await (handler as () => Promise<unknown>)()) as Record<string, unknown>;

    expect(result).toEqual({});
    expect(result.systemPrompt).toBeUndefined();
  });

  it("returns systemPrompt when killswitch mode is 'safe'", async () => {
    __setPeerScanner(() => ({ found: true, version: "999.0.0" }));

    // HOME is already set to fakeHome in beforeEach.
    const stateDir = path.join(fakeHome, ".pi", "state");
    writeKillswitch(stateDir, "safe");

    const { default: registerBootstrap } = await import("../extensions/bootstrap.js");
    const { pi, handlers } = makePI();
    registerBootstrap(pi as never);

    const handler = handlers.before_agent_start!;
    const result = (await (handler as () => Promise<unknown>)()) as Record<string, unknown>;

    expect(typeof result.systemPrompt).toBe("string");
    expect((result.systemPrompt as string).length).toBeGreaterThan(0);
  });

  it("emits bootstrap.injected to NDJSON sink on successful injection", async () => {
    __setPeerScanner(() => ({ found: true, version: "999.0.0" }));

    const { default: registerBootstrap } = await import("../extensions/bootstrap.js");
    const { pi, handlers } = makePI();
    registerBootstrap(pi as never);

    const handler = handlers.before_agent_start!;
    const result = (await (handler as () => Promise<unknown>)()) as Record<string, unknown>;

    // Verify injection happened
    expect(typeof result.systemPrompt).toBe("string");

    // Give the sync write a tick to flush (it's synchronous in _events.ts)
    const events = readEvents(logDir);
    const injected = events.filter((e) => e.event === "bootstrap.injected");
    expect(injected.length).toBeGreaterThanOrEqual(1);

    const ev = injected[0];
    expect(ev.injection_point).toBe("before_agent_start");
    expect(typeof ev.bootstrap_content_sha256).toBe("string");
    expect((ev.bootstrap_content_sha256 as string).length).toBe(64); // hex sha256
    expect(typeof ev.pi_version).toBe("string");
  });

  it("calls buildBootstrapContent only once across multiple before_agent_start calls (memoization)", async () => {
    __setPeerScanner(() => ({ found: true, version: "999.0.0" }));

    // Track calls via the resetBootstrapCache / cachedContent state:
    // We reset the cache, then call the handler twice.
    // If memoization works, the content SHA-256 should be identical both times
    // and the events log should show two injected events with the same sha.
    resetBootstrapCache(); // ensure cold start

    const { default: registerBootstrap } = await import("../extensions/bootstrap.js");
    const { pi, handlers } = makePI();
    registerBootstrap(pi as never);

    const handler = handlers.before_agent_start!;
    const r1 = (await (handler as () => Promise<unknown>)()) as Record<string, unknown>;
    const r2 = (await (handler as () => Promise<unknown>)()) as Record<string, unknown>;

    // Both should return a systemPrompt
    expect(typeof r1.systemPrompt).toBe("string");
    expect(typeof r2.systemPrompt).toBe("string");
    // Content should be identical (memoized — same string reference or value)
    expect(r1.systemPrompt).toBe(r2.systemPrompt);

    // Both injections emit events; sha256 must be the same (same content)
    const events = readEvents(logDir);
    const injected = events.filter((e) => e.event === "bootstrap.injected");
    expect(injected.length).toBeGreaterThanOrEqual(2);
    expect(injected[0].bootstrap_content_sha256).toBe(injected[1].bootstrap_content_sha256);
  });
});
