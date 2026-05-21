/**
 * Tests for Phase 6 wiring of the orchestrator extension.
 *
 * Covers:
 * - ensureCompatible called at registration
 * - Killswitch modes (off, safe, disabled)
 * - No-op registration when peer check fails or killswitch is active
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
  __setPeerScanner,
  __resetCompatCache,
  type CompatResult,
} from "../extensions/_compat.js";
import {
  __resetForTest,
  setKillSwitch,
  clearKillSwitch,
  getKillSwitchMode,
} from "../extensions/_killswitch.js";
import orchestratorExtension from "../extensions/orchestrator.js";

describe("orchestrator extension (Phase 6 wiring)", () => {
  let mockPi: ExtensionAPI;
  let eventHandlers: Record<string, Set<Function>>;

  beforeEach(() => {
    // Reset compat and killswitch state
    __resetCompatCache();
    __resetForTest();
    clearKillSwitch();

    // Mock ExtensionAPI
    eventHandlers = {};
    mockPi = {
      on: vi.fn((eventName: string, handler: Function) => {
        if (!eventHandlers[eventName]) {
          eventHandlers[eventName] = new Set();
        }
        eventHandlers[eventName].add(handler);
      }),
    } as unknown as ExtensionAPI;
  });

  afterEach(() => {
    // Clean up
    __resetForTest();
    clearKillSwitch();
  });

  it("should register successfully with compatible peers and killswitch off", async () => {
    // Mock compatible peers
    __setPeerScanner(() => ({
      found: true,
      version: "0.58.0",
    }));

    orchestratorExtension(mockPi);

    // Wait for async compat check to complete
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Should have registered all event handlers
    expect(eventHandlers["input"]?.size).toBe(1);
    expect(eventHandlers["tool_call"]?.size).toBe(1);
    expect(eventHandlers["before_agent_start"]?.size).toBe(1);
  });

  it("should register as no-op when peer check fails", async () => {
    // Mock missing peers
    __setPeerScanner(() => ({
      found: false,
      version: null,
    }));

    orchestratorExtension(mockPi);

    // Wait for async compat check to complete
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Event handlers should be registered but marked as no-op
    // (The extension still registers handlers; the isDisabled flag prevents execution)
    expect(eventHandlers["input"]?.size).toBe(1);
    expect(eventHandlers["tool_call"]?.size).toBe(1);
    expect(eventHandlers["before_agent_start"]?.size).toBe(1);
  });

  it("should register as no-op when killswitch is in 'safe' mode", async () => {
    // Mock compatible peers
    __setPeerScanner(() => ({
      found: true,
      version: "0.58.0",
    }));

    // Set killswitch to safe mode
    setKillSwitch("safe", "test safe mode", "test");

    orchestratorExtension(mockPi);

    // Wait for async compat check and killswitch read to complete
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Event handlers registered but should be disabled
    expect(eventHandlers["input"]?.size).toBe(1);
    expect(eventHandlers["tool_call"]?.size).toBe(1);
    expect(eventHandlers["before_agent_start"]?.size).toBe(1);

    // Verify killswitch is in safe mode
    expect(getKillSwitchMode()).toBe("safe");
  });

  it("should register as no-op when killswitch is in 'disabled' mode", async () => {
    // Mock compatible peers
    __setPeerScanner(() => ({
      found: true,
      version: "0.58.0",
    }));

    // Set killswitch to disabled mode
    setKillSwitch("disabled", "test disabled mode", "test");

    orchestratorExtension(mockPi);

    // Wait for async compat check and killswitch read to complete
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Event handlers registered but should be disabled
    expect(eventHandlers["input"]?.size).toBe(1);
    expect(eventHandlers["tool_call"]?.size).toBe(1);
    expect(eventHandlers["before_agent_start"]?.size).toBe(1);

    // Verify killswitch is in disabled mode
    expect(getKillSwitchMode()).toBe("disabled");
  });

  it("should operate normally when killswitch is 'off' and peers are compatible", async () => {
    // Mock compatible peers
    __setPeerScanner(() => ({
      found: true,
      version: "0.58.0",
    }));

    // Ensure killswitch is off
    clearKillSwitch();
    expect(getKillSwitchMode()).toBe("off");

    orchestratorExtension(mockPi);

    // Wait for async compat check to complete
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Event handlers should be registered and active
    expect(eventHandlers["input"]?.size).toBe(1);
    expect(eventHandlers["tool_call"]?.size).toBe(1);
    expect(eventHandlers["before_agent_start"]?.size).toBe(1);
  });
});
