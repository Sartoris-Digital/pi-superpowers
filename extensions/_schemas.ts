/**
 * Typebox schema definitions for agent frontmatter and protected-agent allowlist.
 *
 * Used for validating parsed agent .md frontmatter before it reaches the subagent
 * dispatch path, and for loading/validating the protected-agent allowlist file.
 */

import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

// ---------------------------------------------------------------------------
// Known tools
// ---------------------------------------------------------------------------

/** Pi built-in tool names */
const PI_BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;

/** Extension-registered tool names (registered by this package) */
const PI_EXTENSION_TOOLS = ["subagent", "state"] as const;

/** Full closed list of recognised tool names */
export const KNOWN_PI_TOOLS: readonly string[] = [...PI_BUILTIN_TOOLS, ...PI_EXTENSION_TOOLS];

/** Typebox union literal for known tools */
export const KnownToolSchema = Type.Union(
  KNOWN_PI_TOOLS.map((t) => Type.Literal(t)),
);

// ---------------------------------------------------------------------------
// Tier aliases
// ---------------------------------------------------------------------------

export const TierAliasSchema = Type.Union([
  Type.Literal("fast"),
  Type.Literal("standard"),
  Type.Literal("reasoning"),
]);

export type TierAlias = Static<typeof TierAliasSchema>;

// ---------------------------------------------------------------------------
// Agent frontmatter
// ---------------------------------------------------------------------------

/**
 * Schema for parsed agent frontmatter.
 * Rejects unknown fields (additionalProperties: false).
 * tools accepts a single string OR an array of strings restricted to KNOWN_PI_TOOLS.
 */
export const AgentFrontmatterSchema = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    description: Type.String({ minLength: 1 }),
    tools: Type.Optional(
      Type.Union([
        KnownToolSchema,
        Type.Array(KnownToolSchema, { minItems: 1 }),
      ]),
    ),
    model: Type.Optional(Type.String({ minLength: 1 })),
    tier: Type.Optional(TierAliasSchema),
    source: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
);

export type AgentFrontmatter = Static<typeof AgentFrontmatterSchema>;

// ---------------------------------------------------------------------------
// Validation helper
// ---------------------------------------------------------------------------

/**
 * Validate parsed agent frontmatter.
 * Returns { ok: true, value } on success or { ok: false, errors: string[] } on failure.
 */
export function validateAgentFrontmatter(
  parsed: unknown,
): { ok: true; value: AgentFrontmatter } | { ok: false; errors: string[] } {
  if (Value.Check(AgentFrontmatterSchema, parsed)) {
    return { ok: true, value: parsed };
  }
  const errors = [...Value.Errors(AgentFrontmatterSchema, parsed)].map(
    (e) => `${e.path || "/"}: ${e.message}`,
  );
  return { ok: false, errors };
}

// ---------------------------------------------------------------------------
// Protected-agent allowlist schemas
// ---------------------------------------------------------------------------

export const ProtectedAgentAllowlistEntrySchema = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    content_sha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
    reason: Type.String({ minLength: 1 }),
    reviewer: Type.String({ minLength: 1 }),
    reviewed_at: Type.String({
      pattern: "^\\d{4}-\\d{2}-\\d{2}",
      description: "ISO 8601 date or datetime string",
    }),
  },
  { additionalProperties: false },
);

export type ProtectedAgentAllowlistEntry = Static<typeof ProtectedAgentAllowlistEntrySchema>;

export const ProtectedAgentAllowlistFileSchema = Type.Object(
  {
    schema_version: Type.Literal(1),
    entries: Type.Array(ProtectedAgentAllowlistEntrySchema),
  },
  { additionalProperties: true }, // description and future fields allowed
);

export type ProtectedAgentAllowlistFile = Static<typeof ProtectedAgentAllowlistFileSchema>;
