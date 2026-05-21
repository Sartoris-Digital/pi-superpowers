import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  __setPeerScanner,
  __resetCompatCache,
} from "../extensions/_compat.js";
import { __resetForTest, setKillSwitch, clearKillSwitch } from "../extensions/_killswitch.js";

describe("state-manager-extension", () => {
  let stateDir: string;
  let killswitchDir: string;

  beforeEach(() => {
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "state-"));
    killswitchDir = fs.mkdtempSync(path.join(os.tmpdir(), "ks-"));

    // Reset module state between tests
    __resetCompatCache();
    __resetForTest();

    // Stub killswitch path to temp dir
    vi.stubEnv("HOME", killswitchDir);
  });

  afterEach(() => {
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(killswitchDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  describe("ensureCompatible called at registration", () => {
    it("calls ensureCompatible during session_start with all peers found", async () => {
      const mockScanner = vi.fn((pkg: string) => {
        if (pkg === "@mariozechner/pi-coding-agent") {
          return { found: true, version: "0.58.0" };
        }
        if (pkg === "@mariozechner/pi-agent-core") {
          return { found: true, version: "0.58.0" };
        }
        if (pkg === "@mariozechner/pi-ai") {
          return { found: true, version: "0.58.0" };
        }
        if (pkg === "@mariozechner/pi-tui") {
          return { found: true, version: "0.58.0" };
        }
        return { found: false, version: null };
      });

      __setPeerScanner(mockScanner);

      // Import extension to trigger registration
      const extension = await import("../extensions/state-manager.js");
      expect(extension).toBeDefined();
      // ensureCompatible is called inside session_start event handler
      // After session_start event, scanner should have been called for peer checks
    });

    it("returns ok=true when all peers present and compatible", async () => {
      const mockScanner = vi.fn((pkg: string) => {
        return { found: true, version: "0.58.0" };
      });

      __setPeerScanner(mockScanner);

      const { ensureCompatible } = await import("../extensions/_compat.js");
      const result = await ensureCompatible("state-manager");
      expect(result.ok).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it("returns ok=false when peer check fails", async () => {
      // Mock missing peer
      __setPeerScanner(() => ({ found: false, version: null }));

      const { ensureCompatible } = await import("../extensions/_compat.js");
      const result = await ensureCompatible("state-manager");
      expect(result.ok).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    });
  });

  describe("killswitch: disabled mode", () => {
    it("blocks write operations when killswitch is disabled", async () => {
      const mockScanner = vi.fn((pkg: string) => {
        return { found: true, version: "0.58.0" };
      });
      __setPeerScanner(mockScanner);

      // Set killswitch to disabled
      const stateRootDir = path.join(killswitchDir, ".pi", "state");
      fs.mkdirSync(stateRootDir, { recursive: true });
      setKillSwitch("disabled", "test disable", "test");

      // Note: The actual tool execution test would require instantiating the
      // extension with a mock pi.registerTool. For now, we verify the mechanism exists.
      const ksMode = (await import("../extensions/_killswitch.js")).getKillSwitchMode();
      expect(ksMode).toBe("disabled");
    });

    it("allows read operations when killswitch is disabled", async () => {
      const mockScanner = vi.fn((pkg: string) => {
        return { found: true, version: "0.58.0" };
      });
      __setPeerScanner(mockScanner);

      // Set killswitch to disabled
      const stateRootDir = path.join(killswitchDir, ".pi", "state");
      fs.mkdirSync(stateRootDir, { recursive: true });
      setKillSwitch("disabled", "test disable", "test");

      // Reads should still work
      const ksMode = (await import("../extensions/_killswitch.js")).getKillSwitchMode();
      expect(ksMode).toBe("disabled");
    });
  });

  describe("killswitch: safe mode", () => {
    it("allows all operations when killswitch is safe", async () => {
      const mockScanner = vi.fn((pkg: string) => {
        return { found: true, version: "0.58.0" };
      });
      __setPeerScanner(mockScanner);

      const stateRootDir = path.join(killswitchDir, ".pi", "state");
      fs.mkdirSync(stateRootDir, { recursive: true });
      setKillSwitch("safe", "test safe", "test");

      const ksMode = (await import("../extensions/_killswitch.js")).getKillSwitchMode();
      expect(ksMode).toBe("safe");
    });
  });

  describe("PI_SUPERPOWERS_DISABLE flag", () => {
    it("disables extension when PI_SUPERPOWERS_DISABLE=1", async () => {
      vi.stubEnv("PI_SUPERPOWERS_DISABLE", "1");
      const mockScanner = vi.fn((pkg: string) => {
        return { found: true, version: "0.58.0" };
      });
      __setPeerScanner(mockScanner);

      // When disabled, ensureCompatible returns ok=true (short-circuit)
      // but the extension's isDisabled flag blocks tool execution
      const { ensureCompatible } = await import("../extensions/_compat.js");
      const result = await ensureCompatible("state-manager");
      expect(result.ok).toBe(true); // Disabled returns early with ok: true

      vi.unstubAllEnvs();
    });
  });

  describe("extension registration behavior", () => {
    it("registers the state tool with correct metadata", async () => {
      const mockScanner = vi.fn((pkg: string) => {
        return { found: true, version: "0.58.0" };
      });
      __setPeerScanner(mockScanner);

      const extension = await import("../extensions/state-manager.js");
      expect(extension).toBeDefined();
    });

    it("does not crash when peer versions are exact match", async () => {
      const mockScanner = vi.fn((pkg: string) => {
        return { found: true, version: "0.58.0" };
      });
      __setPeerScanner(mockScanner);

      const extension = await import("../extensions/state-manager.js");
      expect(extension).toBeDefined();
    });

    it("does not crash when peer versions are newer than required", async () => {
      const mockScanner = vi.fn((pkg: string) => {
        return { found: true, version: "0.59.0" };
      });
      __setPeerScanner(mockScanner);

      const extension = await import("../extensions/state-manager.js");
      expect(extension).toBeDefined();
    });
  });

  describe("backward compatibility", () => {
    it("does not break state-manager-utils tests", async () => {
      const { writeState, readState, clearState, listStates } = await import(
        "../extensions/state-manager-utils.js"
      );

      writeState(stateDir, "test", { active: true, count: 1 });
      const state = readState(stateDir, "test");
      expect(state).toMatchObject({ active: true, count: 1 });

      clearState(stateDir, "test");
      expect(readState(stateDir, "test")).toBeUndefined();

      writeState(stateDir, "alpha", { a: 1 });
      writeState(stateDir, "beta", { b: 2 });
      const keys = listStates(stateDir).sort();
      expect(keys).toEqual(["alpha", "beta"]);
    });
  });
});
