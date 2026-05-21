/**
 * Protected-agent allowlist helpers for pi-superpowers.
 *
 * Exports building blocks for the Phase 6 subagent override check.
 * Does NOT wire into the live subagent extension — that wiring is Phase 6.
 *
 * A "protected" agent is one whose system-prompt content can affect security-
 * sensitive review decisions (e.g. code-reviewer, security-reviewer).  When
 * a project- or user-scope file overrides a protected agent name, the override
 * must either be present in the allowlist (with a matching content hash) or
 * the caller must handle the "not_in_allowlist" result appropriately
 * (prompt in interactive contexts; fail closed in non-interactive ones).
 */

import * as fs from "node:fs";
import * as crypto from "node:crypto";

import { Value } from "@sinclair/typebox/value";
import { ProtectedAgentAllowlistFileSchema } from "./_schemas.js";
import type { ProtectedAgentAllowlistFile } from "./_schemas.js";

// ---------------------------------------------------------------------------
// Protected agent names
// ---------------------------------------------------------------------------

export const PROTECTED_AGENT_NAMES = [
  "code-reviewer",
  "security-reviewer",
  "issue-validator",
  "planner",
  "architect",
  "critic",
  "bug-hunter",
  "analyst",
] as const;

export type ProtectedAgentName = (typeof PROTECTED_AGENT_NAMES)[number];

/**
 * Returns true if `name` is a protected agent name.
 */
export function isProtectedAgent(name: string): boolean {
  return (PROTECTED_AGENT_NAMES as readonly string[]).includes(name);
}

// ---------------------------------------------------------------------------
// Allowlist loading
// ---------------------------------------------------------------------------

/**
 * Load and validate the allowlist file at `allowlistPath`.
 * Returns the parsed file or null if missing / invalid.
 */
function loadAllowlist(allowlistPath: string): ProtectedAgentAllowlistFile | null {
  if (!fs.existsSync(allowlistPath)) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(allowlistPath, "utf-8"));
  } catch {
    return null;
  }

  if (!Value.Check(ProtectedAgentAllowlistFileSchema, raw)) return null;
  return raw;
}

// ---------------------------------------------------------------------------
// Override check
// ---------------------------------------------------------------------------

export type AllowCheckReason =
  | "in_allowlist"
  | "not_protected"
  | "not_in_allowlist"
  | "allowlist_missing";

export interface AllowCheckResult {
  allowed: boolean;
  reason: AllowCheckReason;
}

/**
 * Determine whether an agent override is allowed.
 *
 * @param agentName       - The name declared in the agent frontmatter
 * @param sourcePath      - Absolute (or relative) file path of the agent .md
 * @param agentBodyContent - The full raw content of the agent .md file (used for hashing)
 * @param allowlistPath   - Path to the protected-agent-allowlist.json file
 */
export function isOverrideAllowed(
  agentName: string,
  sourcePath: string,
  agentBodyContent: string,
  allowlistPath: string,
): AllowCheckResult {
  if (!isProtectedAgent(agentName)) {
    return { allowed: true, reason: "not_protected" };
  }

  const allowlist = loadAllowlist(allowlistPath);
  if (allowlist === null) {
    return { allowed: false, reason: "allowlist_missing" };
  }

  const sha256 = crypto.createHash("sha256").update(agentBodyContent, "utf-8").digest("hex");

  const matched = allowlist.entries.some(
    (entry) => entry.path === sourcePath && entry.content_sha256 === sha256,
  );

  if (matched) {
    return { allowed: true, reason: "in_allowlist" };
  }

  return { allowed: false, reason: "not_in_allowlist" };
}
