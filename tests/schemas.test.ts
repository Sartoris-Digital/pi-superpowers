import { describe, it, expect } from "vitest";
import {
  validateAgentFrontmatter,
  KNOWN_PI_TOOLS,
  AgentFrontmatterSchema,
} from "../extensions/_schemas.js";
import { Value } from "@sinclair/typebox/value";

describe("validateAgentFrontmatter", () => {
  it("accepts a valid minimal frontmatter", () => {
    const result = validateAgentFrontmatter({ name: "worker", description: "Does work" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.name).toBe("worker");
    }
  });

  it("accepts frontmatter with all optional fields", () => {
    const result = validateAgentFrontmatter({
      name: "worker",
      description: "Does work",
      tools: ["read", "bash"],
      model: "claude-haiku-4-5",
      tier: "fast",
    });
    expect(result.ok).toBe(true);
  });

  it("accepts tools as a single string from the closed list", () => {
    const result = validateAgentFrontmatter({
      name: "worker",
      description: "Does work",
      tools: "read",
    });
    expect(result.ok).toBe(true);
  });

  it("rejects tools containing uppercase Claude primitives (Read, Bash)", () => {
    const result = validateAgentFrontmatter({
      name: "worker",
      description: "Does work",
      tools: ["Read", "Bash"],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });

  it("rejects a single uppercase tool string", () => {
    const result = validateAgentFrontmatter({
      name: "worker",
      description: "Does work",
      tools: "Read",
    });
    expect(result.ok).toBe(false);
  });

  it("accepts model string claude-haiku-4-5 (open-ended model field)", () => {
    const result = validateAgentFrontmatter({
      name: "worker",
      description: "Does work",
      model: "claude-haiku-4-5",
    });
    expect(result.ok).toBe(true);
  });

  it("accepts arbitrary model strings (model field is open-ended)", () => {
    const result = validateAgentFrontmatter({
      name: "worker",
      description: "Does work",
      model: "gpt-4o",
    });
    expect(result.ok).toBe(true);
  });

  it("rejects tier: opus (closed enum, only fast/standard/reasoning)", () => {
    const result = validateAgentFrontmatter({
      name: "worker",
      description: "Does work",
      tier: "opus",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.includes("tier") || e.includes("Expected"))).toBe(true);
    }
  });

  it("accepts all valid tier values", () => {
    for (const tier of ["fast", "standard", "reasoning"] as const) {
      const result = validateAgentFrontmatter({ name: "w", description: "d", tier });
      expect(result.ok, `tier ${tier} should be valid`).toBe(true);
    }
  });

  it("rejects unknown field mcpServer (strict additionalProperties)", () => {
    const result = validateAgentFrontmatter({
      name: "worker",
      description: "Does work",
      mcpServer: "some-server",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.toLowerCase().includes("unexpected") || e.includes("mcpServer"))).toBe(true);
    }
  });

  it("rejects missing required name field", () => {
    const result = validateAgentFrontmatter({ description: "Does work" });
    expect(result.ok).toBe(false);
  });

  it("rejects missing required description field", () => {
    const result = validateAgentFrontmatter({ name: "worker" });
    expect(result.ok).toBe(false);
  });
});

describe("KNOWN_PI_TOOLS", () => {
  it("contains Pi built-in tools", () => {
    for (const tool of ["read", "bash", "edit", "write", "grep", "find", "ls"]) {
      expect(KNOWN_PI_TOOLS).toContain(tool);
    }
  });

  it("contains extension-registered tools", () => {
    expect(KNOWN_PI_TOOLS).toContain("subagent");
    expect(KNOWN_PI_TOOLS).toContain("state");
  });

  it("has 9 total tools (7 built-in + 2 extension)", () => {
    expect(KNOWN_PI_TOOLS.length).toBe(9);
  });
});

describe("AgentFrontmatterSchema direct validation", () => {
  it("rejects empty tools array", () => {
    const result = validateAgentFrontmatter({
      name: "worker",
      description: "d",
      tools: [],
    });
    // empty array fails minItems: 1
    expect(result.ok).toBe(false);
  });
});
