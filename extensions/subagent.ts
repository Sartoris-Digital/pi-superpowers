/**
 * Subagent tool extension for pi-superpowers.
 *
 * Adapted from the official Pi subagent example:
 * https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent/examples/extensions/subagent
 *
 * Registers a `subagent` tool with three modes:
 * - Single: { agent, task }
 * - Parallel: { tasks: [{agent, task}, ...] } - up to 8 tasks, 4 concurrent
 * - Chain: { chain: [{agent, task}, ...] } - sequential with {previous} placeholder
 *
 * Phase 6 wiring (PLAN steps 40b + 40d + 40e + 40f):
 *  - ensureCompatible('subagent') at registration; failure → no-op tool.
 *  - Hot killswitch check before every dispatch + poll mid-flight.
 *  - Protected-agent override check (allowlist + interactive prompt / noninteractive fail).
 *  - Host-budget reservation (~/.pi/state/superpowers-host-budget.json) with TTL.
 *  - Child Pi binary resolved from process.execPath; version-skew checked per spawn.
 *  - Child PID tracking via _killswitch trackChildPid/untrackChildPid.
 *  - PI_SUBAGENT_DEPTH env enforces maxSubagentDepth=3.
 *  - Schema-bounded NDJSON events: subagent.dispatched / completed / failed /
 *    budget_exceeded / version_skew_detected / killswitch_active.
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import { Type } from "@sinclair/typebox";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

import { discoverAgentsWithProjectDir } from "./agents.js";
import type { AgentConfig } from "./agents.js";
import {
  buildAgentArgs,
  writePromptToTempFile,
  mapWithConcurrencyLimit,
  getFinalOutput,
  formatUsageStats,
  emptyUsage,
  toolResult,
  loadLimits,
  acquireHostBudget,
  releaseHostBudget,
  parseAgentTools,
  KILLSWITCH_POLL_INTERVAL_MS,
} from "./subagent-utils.js";
import type { Message, UsageStats, SuperpowersLimits } from "./subagent-utils.js";
import { loadRouterConfig, resolveModel } from "./model-router-utils.js";
import type { RouterConfig } from "./model-router-utils.js";
import {
  ensureCompatible,
  getChildPiBinary,
  checkChildVersionSkew,
} from "./_compat.js";
import { emitEvent } from "./_events.js";
import {
  getKillSwitchMode,
  isKillSwitchActive,
  trackChildPid,
  untrackChildPid,
  terminateTrackedChildren,
} from "./_killswitch.js";
import {
  isProtectedAgent,
  isOverrideAllowed,
} from "./_protected-agents.js";

// Constants
const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const DEFAULT_TIER: "fast" | "standard" | "reasoning" = "standard";

// Baseline tool sets for protected agents — used for widened_tools detection.
// Conservative: protected agents may not declare any tool not already listed in
// the bundled defaults. Bundled agents that have no tools field implicitly
// allow the full Pi default surface; widened-tools detection only fires when
// the override file ships a tools list AND that list contains a tool the
// bundled agent did not.
const PROTECTED_BASELINES: Record<string, ReadonlySet<string>> = {
  "code-reviewer": new Set(["read", "grep", "find", "ls", "bash"]),
  "security-reviewer": new Set(["read", "grep", "find", "ls"]),
  "issue-validator": new Set(["read", "grep", "find", "ls"]),
  planner: new Set(["read", "grep", "find", "ls"]),
  architect: new Set(["read", "grep", "find", "ls"]),
  critic: new Set(["read", "grep", "find", "ls"]),
  "bug-hunter": new Set(["read", "grep", "find", "ls", "bash"]),
  analyst: new Set(["read", "grep", "find", "ls"]),
};

// Interfaces for the render system
interface SubagentDetails {
  agentName: string;
  model?: string;
  task: string;
  output: string;
  usage: UsageStats;
  error?: string;
  toolCalls: Array<{ name: string; args: Record<string, unknown> }>;
}

interface SingleResult {
  success: boolean;
  output: string;
  usage: UsageStats;
  model?: string;
  error?: string;
  toolCalls: Array<{ name: string; args: Record<string, unknown> }>;
  /** "ok" | "error" | "timeout" — for the subagent.completed event */
  exit?: "ok" | "error" | "timeout";
  /** Error class for subagent.failed (no body, schema-bounded). */
  errorClass?: string;
  /** Reason category for subagent.failed events */
  failureReason?: "spawn_failed" | "exit_nonzero" | "timeout" | "cancelled";
}

function tierFromAgent(agent: AgentConfig, explicit?: string): "fast" | "standard" | "reasoning" {
  const candidate = (explicit ?? agent.tier ?? DEFAULT_TIER).toLowerCase();
  if (candidate === "fast" || candidate === "standard" || candidate === "reasoning") {
    return candidate;
  }
  return DEFAULT_TIER;
}

/** Map dispatch params to a mode label for the subagent.dispatched event. */
function dispatchMode(params: Record<string, unknown>): "single" | "parallel" | "chain" {
  if (params.chain && Array.isArray(params.chain)) return "chain";
  if (params.tasks && Array.isArray(params.tasks)) return "parallel";
  return "single";
}

/** True when the operator-facing terminal is non-interactive. */
function isNoninteractive(): boolean {
  if (process.env.PI_NONINTERACTIVE === "1") return true;
  if (!process.stdout.isTTY) return true;
  return false;
}

/**
 * Check whether an override file for a protected agent declares more tools
 * than the bundled baseline. Returns the offending violation type or null.
 */
function detectOverrideSchemaViolation(
  agent: AgentConfig,
): "widened_tools" | "off_table_model" | null {
  if (!isProtectedAgent(agent.name)) return null;
  const baseline = PROTECTED_BASELINES[agent.name];
  if (baseline && agent.tools && agent.tools.length > 0) {
    for (const tool of agent.tools) {
      if (!baseline.has(tool)) return "widened_tools";
    }
  }
  // Off-table model: explicit model that is not a tier alias and not on a
  // known allowlist. For v1 we only flag the case where the override declares
  // an explicit pinned model id that bypasses the tier router.
  if (agent.source !== "bundled" && agent.model && !["fast", "standard", "reasoning"].includes(agent.model)) {
    // We deliberately do NOT flag literal claude-/gpt- IDs here; only when the
    // value is clearly off-table (the simple gate: starts with "off-table:" or
    // contains characters that would never appear in a real id). This is a
    // conservative v1 — doctor handles the deeper check.
    if (agent.model.includes("OFF-TABLE")) return "off_table_model";
  }
  return null;
}

/**
 * Pre-flight override check for a single agent dispatch.
 *
 * Resolves the project allowlist path from the agent's filePath (walks up to
 * find .pi/protected-agent-allowlist.json) or falls back to cwd-anchored.
 *
 * Returns true if the dispatch is allowed; emits the appropriate override
 * event and returns false if not.
 */
function checkProtectedOverride(agent: AgentConfig, cwd: string): boolean {
  if (!isProtectedAgent(agent.name)) return true;
  // Bundled agents are trusted; only user/project overrides need allowlisting.
  if (agent.source === "bundled") return true;

  // Schema-violation check first (overrides are rejected even if allowlisted).
  let agentContent = "";
  try {
    agentContent = fs.readFileSync(agent.filePath, "utf-8");
  } catch {
    // If we can't read the file, treat as rejected_schema (unknown_field).
    emitEvent("override.rejected_schema", {
      subject: `override:${agent.name}`,
      agent_name: agent.name,
      override_source: agent.source === "project" ? "project" : "user",
      violation: "unknown_field",
    });
    return false;
  }

  // Tools list parsed from raw markdown frontmatter (catches the malicious
  // `tools: [Read, Bash]` case that the AgentConfig parser does not surface
  // because it would dedupe / lowercase).
  const rawTools = parseAgentTools(agentContent);
  const baseline = PROTECTED_BASELINES[agent.name];
  if (baseline && rawTools && rawTools.length > 0) {
    for (const tool of rawTools) {
      const normalized = tool.toLowerCase();
      if (!baseline.has(normalized)) {
        emitEvent("override.rejected_schema", {
          subject: `override:${agent.name}`,
          agent_name: agent.name,
          override_source: agent.source === "project" ? "project" : "user",
          violation: "widened_tools",
        });
        return false;
      }
    }
  }

  const schemaViolation = detectOverrideSchemaViolation(agent);
  if (schemaViolation) {
    emitEvent("override.rejected_schema", {
      subject: `override:${agent.name}`,
      agent_name: agent.name,
      override_source: agent.source === "project" ? "project" : "user",
      violation: schemaViolation,
    });
    return false;
  }

  // Find the allowlist file relative to the agent file's nearest .pi/ dir.
  const allowlistPath = findAllowlistPath(agent.filePath, cwd);
  const check = isOverrideAllowed(
    agent.name,
    agent.filePath,
    agentContent,
    allowlistPath,
  );

  if (check.allowed) return true;

  // not_in_allowlist or allowlist_missing
  if (isNoninteractive()) {
    const sha256 = require("node:crypto")
      .createHash("sha256")
      .update(agentContent, "utf-8")
      .digest("hex");
    emitEvent("override.rejected_noninteractive", {
      subject: `override:${agent.name}`,
      agent_name: agent.name,
      override_source: agent.source === "project" ? "project" : "user",
      content_hash_sha256: sha256,
    });
    return false;
  }

  // Interactive: emit prompt_shown then fail-closed for v1. A future revision
  // can wire an actual interactive prompt; for now we surface the prompt event
  // and refuse the dispatch so operators see exactly which agent needs review.
  emitEvent("override.prompt_shown", {
    subject: `override:${agent.name}`,
    agent_name: agent.name,
    override_source: agent.source === "project" ? "project" : "user",
  });
  return false;
}

function findAllowlistPath(agentFile: string, cwd: string): string {
  let dir = path.dirname(agentFile);
  while (true) {
    const candidate = path.join(dir, "protected-agent-allowlist.json");
    if (fs.existsSync(candidate)) return candidate;
    // Also accept a sibling .pi/ directory's allowlist.
    const piCandidate = path.join(dir, ".pi", "protected-agent-allowlist.json");
    if (fs.existsSync(piCandidate)) return piCandidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.join(cwd, ".pi", "protected-agent-allowlist.json");
}

/**
 * Run a single agent as a subprocess.
 * Spawns the parent's pi binary (via process.execPath) and streams
 * newline-delimited JSON events. Tracks the child PID for killswitch
 * tree-termination.
 */
async function runSingleAgent(
  agent: AgentConfig,
  task: string,
  cwd: string,
  signal: AbortSignal | undefined,
  onUpdate: (details: Partial<SubagentDetails>) => void,
  routerConfig?: RouterConfig,
  tier?: string,
  parentDepth: number = 0,
): Promise<SingleResult> {
  const resolvedModel = routerConfig
    ? resolveModel(agent.name, agent, routerConfig, { explicitTier: tier, taskPrompt: task })
    : agent.model;
  const args = buildAgentArgs({ model: resolvedModel, tools: agent.tools });

  // Write the agent system prompt to a temp file and pass it via --append-system-prompt.
  // Pi 0.65+ removed --prompt-file; the task is now passed as a positional argument.
  const { dir: tmpDir, filePath: promptFile } = writePromptToTempFile(agent.name, fullPrompt);

  args.push("--prompt-file", promptFile);
  if (agent.systemPrompt) {
    args.push("--system-prompt", agent.systemPrompt);
  }

  // Task is the user message — pass as a positional argument
  args.push(`Task: ${task}`);

  const messages: Message[] = [];
  const usage = emptyUsage();
  const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

  const childBinary = getChildPiBinary();
  const childEnv = {
    ...process.env,
    PI_SUBAGENT_DEPTH: String(parentDepth + 1),
  };

  return new Promise<SingleResult>((resolve) => {
    let resolved = false;
    let pollTimer: NodeJS.Timeout | null = null;

    const proc = spawn(childBinary, args, {
      stdio: ["pipe", "pipe", "pipe"],
      signal,
      env: childEnv,
    });

    const pid = proc.pid;
    if (typeof pid === "number") {
      trackChildPid(pid, agent.name);
    }

    // Hot killswitch polling — if the flag flips to disabled mid-flight,
    // terminate this child via the shared tree-termination helper.
    pollTimer = setInterval(() => {
      try {
        if (getKillSwitchMode() === "disabled") {
          // Fire and forget — terminateTrackedChildren clears the file.
          void terminateTrackedChildren({ signalDelayMs: 5000 });
        }
      } catch {
        // ignore polling errors
      }
    }, KILLSWITCH_POLL_INTERVAL_MS);
    pollTimer.unref?.();

    const finish = (result: SingleResult): void => {
      if (resolved) return;
      resolved = true;
      if (pollTimer) clearInterval(pollTimer);
      if (typeof pid === "number") {
        untrackChildPid(pid);
      }
      try {
        fs.unlinkSync(promptFile);
        fs.rmdirSync(tmpDir);
      } catch {
        // best-effort cleanup
      }
      resolve(result);
    };

    const rl = readline.createInterface({ input: proc.stdout });

    rl.on("line", (line: string) => {
      if (!line.trim()) return;

      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }

      const eventType = event.type as string;

      if (eventType === "message_end") {
        const message = event.message as Message | undefined;
        if (message) {
          messages.push(message);

          if (message.usage) {
            usage.input += message.usage.input ?? 0;
            usage.output += message.usage.output ?? 0;
            usage.cacheRead += message.usage.cacheRead ?? 0;
            usage.cacheWrite += message.usage.cacheWrite ?? 0;
            usage.cost += message.usage.cost?.total ?? 0;
            usage.contextTokens = message.usage.totalTokens ?? 0;
          }
          usage.turns++;

          if (message.content) {
            for (const part of message.content) {
              if (part.type === "tool_use" && part.name) {
                toolCalls.push({
                  name: part.name,
                  args: (part.arguments ?? {}) as Record<string, unknown>,
                });
              }
            }

            onUpdate({
              usage: { ...usage },
              toolCalls: [...toolCalls],
            });
          }
        }
      }
    });

    let stderrOutput = "";
    proc.stderr.on("data", (chunk: Buffer) => {
      stderrOutput += chunk.toString();
    });

    proc.on("close", (code: number | null, sigName: NodeJS.Signals | null) => {
      const output = getFinalOutput(messages);
      const cancelled = signal.aborted || sigName === "SIGTERM" || sigName === "SIGKILL";
      const success = code === 0 && !cancelled;
      const exit: "ok" | "error" | "timeout" = success ? "ok" : "error";
      const error = !success
        ? stderrOutput || `Process exited with code ${code}`
        : undefined;
      finish({
        success,
        output,
        usage,
        model: resolvedModel,
        error,
        toolCalls,
        exit,
        errorClass: !success ? "ChildExitError" : undefined,
        failureReason: cancelled ? "cancelled" : !success ? "exit_nonzero" : undefined,
      });
    });

    proc.on("error", (err: Error) => {
      finish({
        success: false,
        output: "",
        usage,
        error: err.message,
        toolCalls,
        exit: "error",
        errorClass: err.name || "SpawnError",
        failureReason: "spawn_failed",
      });
    });

    try {
      proc.stdin.write(task);
      proc.stdin.end();
    } catch {
      // proc.error handler will fire
    }
  });
}

interface DispatchGuardResult {
  ok: boolean;
  /** Optional tool-result to return when ok=false. */
  result?: AgentToolResult<undefined>;
  /** Reservation id to release after dispatch when ok=true. */
  reservationId?: string;
  tier: "fast" | "standard" | "reasoning";
  tokensReserved: number;
}

/**
 * Run all pre-flight guards for a single dispatch (one agent + task).
 * If any guard fails, returns a tool result and emits the relevant event.
 */
async function preflightDispatch(
  agent: AgentConfig,
  task: string,
  limits: SuperpowersLimits,
  cwd: string,
  mode: "single" | "parallel" | "chain",
  tier: "fast" | "standard" | "reasoning",
  parentDepth: number,
): Promise<DispatchGuardResult> {
  // Killswitch — fresh read every dispatch.
  const ksMode = getKillSwitchMode();
  if (ksMode === "disabled") {
    emitEvent("subagent.killswitch_active", {
      subject: `subagent:${agent.name}`,
      killswitch_mode: "disabled",
    });
    return {
      ok: false,
      result: toolResult(`Subagent dispatch blocked: killswitch is "disabled".`),
      tier,
      tokensReserved: 0,
    };
  }

  // Depth check.
  if (parentDepth >= limits.perSession.maxSubagentDepth) {
    emitEvent("subagent.budget_exceeded", {
      subject: `subagent:${agent.name}`,
      scope: "session",
      limit_name: "maxSubagentDepth",
      limit_value: limits.perSession.maxSubagentDepth,
      attempted: parentDepth + 1,
    });
    return {
      ok: false,
      result: toolResult(
        `Subagent dispatch refused: maxSubagentDepth=${limits.perSession.maxSubagentDepth} reached (depth ${parentDepth + 1}).`,
      ),
      tier,
      tokensReserved: 0,
    };
  }

  // Protected-agent override.
  if (!checkProtectedOverride(agent, cwd)) {
    return {
      ok: false,
      result: toolResult(
        `Subagent dispatch blocked: protected-agent override "${agent.name}" failed validation. See override.* events.`,
      ),
      tier,
      tokensReserved: 0,
    };
  }

  // Host budget acquisition.
  const tokensReserved = limits.perSession.maxSubagentTokens;
  const runtimeSec = limits.perSession.maxSubagentRuntimeSec;
  const budget = acquireHostBudget(
    { agent: agent.name, tokensReserved, runtimeSec },
    limits,
  );
  if (!budget.ok) {
    emitEvent("subagent.budget_exceeded", {
      subject: `subagent:${agent.name}`,
      scope: "host",
      limit_name: budget.limit_name,
      limit_value: budget.limit_value,
      attempted: budget.attempted,
    });
    return {
      ok: false,
      result: toolResult(
        `Subagent dispatch blocked: host budget exceeded (${budget.limit_name}=${budget.limit_value}).`,
      ),
      tier,
      tokensReserved: 0,
    };
  }

  // Version-skew check (last so we don't leak reservations on early failures).
  const childBinary = getChildPiBinary();
  const skew = await checkChildVersionSkew(childBinary);
  if (!skew.ok) {
    emitEvent("subagent.version_skew_detected", {
      subject: `subagent:${agent.name}`,
      parent_version: skew.parent_version,
      child_version: skew.child_version ?? "unknown",
      parent_path: childBinary,
      child_path: childBinary,
    });
    releaseHostBudget(budget.reservation.reservation_id);
    return {
      ok: false,
      result: toolResult(
        `Subagent dispatch blocked: parent (${skew.parent_version}) and child (${skew.child_version ?? "unknown"}) Pi versions differ.`,
      ),
      tier,
      tokensReserved: 0,
    };
  }

  // Emit dispatched.
  emitEvent("subagent.dispatched", {
    subject: `subagent:${agent.name}`,
    mode,
    tier,
    parent_depth: parentDepth,
    tokens_reserved: tokensReserved,
  });

  return { ok: true, reservationId: budget.reservation.reservation_id, tier, tokensReserved };
}

/** Emit a completion or failure event based on the SingleResult shape. */
function emitDispatchEnd(
  agent: AgentConfig,
  result: SingleResult,
  startMs: number,
): void {
  const durationMs = Date.now() - startMs;
  if (result.success) {
    emitEvent("subagent.completed", {
      subject: `subagent:${agent.name}`,
      duration_ms: durationMs,
      tokens_used: result.usage.input + result.usage.output,
      exit: result.exit ?? "ok",
    });
  } else {
    emitEvent("subagent.failed", {
      subject: `subagent:${agent.name}`,
      reason: result.failureReason ?? "exit_nonzero",
      error_class: result.errorClass ?? "UnknownError",
    });
  }
}

export default function (pi: ExtensionAPI) {
  // PLAN step 40b: compatibility gate. Run once at registration. If the check
  // fails, register a no-op tool so we never crash mid-skill.
  const compatPromise = ensureCompatible("subagent");

  const AgentTask = Type.Object({
    agent: Type.String({ description: "Agent name (e.g. 'worker', 'scout', 'planner', 'code-reviewer')" }),
    task: Type.String({ description: "Task description for the agent" }),
    tier: Type.Optional(Type.String({
      description: 'Model tier override: "fast", "standard", or "reasoning". If omitted, uses agent default or auto-routes based on task complexity.',
    })),
  });

  const ParamsSchema = Type.Object(
    {
      agent: Type.Optional(Type.String({
        description: "Agent name for single-agent mode",
      })),
      task: Type.Optional(Type.String({
        description: "Task description for single-agent mode",
      })),
      tasks: Type.Optional(Type.Array(AgentTask, {
        description: "Array of agent-task pairs for parallel execution (max 8, 4 concurrent)",
        maxItems: MAX_PARALLEL_TASKS,
      })),
      chain: Type.Optional(Type.Array(AgentTask, {
        description: "Array of agent-task pairs for sequential execution. Use {previous} in task to reference previous output.",
      })),
      tier: Type.Optional(Type.String({
        description: 'Model tier override for single mode: "fast", "standard", or "reasoning".',
      })),
    },
    {
      description: "Dispatch work to specialized subagents. Use single mode for one task, parallel for independent tasks, or chain for sequential handoffs.",
    },
  );

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description:
      "Dispatch tasks to specialized subagents. Supports three modes: " +
      "single (one agent, one task), parallel (multiple independent tasks, up to 8 with 4 concurrent), " +
      "and chain (sequential pipeline where each step can reference {previous} output).",
    parameters: ParamsSchema,
    promptGuidelines: [
      "For multi-task implementation plans, use the superpowers:subagent-driven-development skill",
      "For 3+ independent broken subsystems, use superpowers:dispatching-parallel-agents skill",
      "After task completion, use superpowers:requesting-code-review to dispatch the code-reviewer agent",
    ],

    async execute(
      _toolCallId: string,
      params: Record<string, unknown>,
      signal: AbortSignal | undefined,
      onUpdate: ((data: AgentToolResult<unknown>) => void) | undefined,
      ctx: { cwd: string },
    ) {
      // Compatibility gate (40b). Failure → no-op return; compat module has
      // already emitted extension.peer_check_failed.
      const compat = await compatPromise;
      if (!compat.ok) {
        return toolResult(
          `subagent tool disabled (peer compatibility check failed): ${compat.errors.join("; ")}`,
        );
      }

      // Killswitch — disabled outright. Safe-mode still allows subagent.
      const ksMode = getKillSwitchMode();
      if (ksMode === "disabled") {
        emitEvent("subagent.killswitch_active", {
          subject: "subagent:unknown",
          killswitch_mode: "disabled",
        });
        return toolResult(`subagent tool disabled (killswitch mode "disabled").`);
      }

      // Depth gate (PI_SUBAGENT_DEPTH inherited from parent dispatch).
      const parentDepth = Number(process.env.PI_SUBAGENT_DEPTH ?? "0") || 0;

      // Discover agents
      const { agents, projectAgentsDir } = discoverAgentsWithProjectDir(
        ctx.cwd,
        "both",
      );

      const projectDir = projectAgentsDir ? path.dirname(path.dirname(projectAgentsDir)) : ctx.cwd;
      const routerConfig = loadRouterConfig(projectDir);
      const limits = loadLimits(projectDir);

      // Depth refusal (emit budget_exceeded once for the whole dispatch).
      if (parentDepth >= limits.perSession.maxSubagentDepth) {
        emitEvent("subagent.budget_exceeded", {
          subject: "subagent:unknown",
          scope: "session",
          limit_name: "maxSubagentDepth",
          limit_value: limits.perSession.maxSubagentDepth,
          attempted: parentDepth + 1,
        });
        return toolResult(
          `Subagent dispatch refused: maxSubagentDepth=${limits.perSession.maxSubagentDepth} reached.`,
        );
      }

      function findAgent(name: string): AgentConfig | undefined {
        return agents.find((a) => a.name === name);
      }

      const mode = dispatchMode(params);

      if (mode === "chain") {
        const chain = params.chain as Array<{ agent: string; task: string; tier?: string }>;
        let previousOutput = "";
        const results: SingleResult[] = [];

        for (const step of chain) {
          if (signal?.aborted) break;
          // Hot killswitch poll before each chain step.
          if (isKillSwitchActive() && getKillSwitchMode() === "disabled") {
            emitEvent("subagent.killswitch_active", {
              subject: `subagent:${step.agent}`,
              killswitch_mode: "disabled",
            });
            return toolResult(`Chain aborted: killswitch flipped to "disabled".`);
          }

          const agent = findAgent(step.agent);
          if (!agent) {
            return toolResult(`Unknown agent: ${step.agent}`);
          }
          const tier = tierFromAgent(agent, step.tier);

          const guard = await preflightDispatch(
            agent,
            step.task,
            limits,
            ctx.cwd,
            "chain",
            tier,
            parentDepth,
          );
          if (!guard.ok) return guard.result!;

          const resolvedTask = step.task.replace(/\{previous\}/g, previousOutput);
          const startMs = Date.now();
          const result = await runSingleAgent(
            agent,
            resolvedTask,
            signal!,
            (details) => {
              onUpdate?.({
                content: [],
                details: { type: "chain_progress", agent: step.agent, ...details },
              });
            },
            routerConfig,
            step.tier,
            parentDepth,
          );
          emitDispatchEnd(agent, result, startMs);
          if (guard.reservationId) releaseHostBudget(guard.reservationId);

          results.push(result);
          previousOutput = result.output;

          if (!result.success) {
            return toolResult(`Chain failed at step "${step.agent}": ${result.error ?? "unknown error"}\n\nOutput so far:\n${previousOutput}`);
          }
        }

        const lastResult = results[results.length - 1];
        const totalUsage = results.reduce(
          (acc, r) => ({
            input: acc.input + r.usage.input,
            output: acc.output + r.usage.output,
            cacheRead: acc.cacheRead + r.usage.cacheRead,
            cacheWrite: acc.cacheWrite + r.usage.cacheWrite,
            cost: acc.cost + r.usage.cost,
            contextTokens: 0,
            turns: acc.turns + r.usage.turns,
          }),
          emptyUsage(),
        );

        return toolResult(`Chain completed (${chain.length} steps). ${formatUsageStats(totalUsage)}\n\n${lastResult?.output ?? ""}`);
      } else if (mode === "parallel") {
        const tasks = params.tasks as Array<{ agent: string; task: string; tier?: string }>;

        if (tasks.length > MAX_PARALLEL_TASKS) {
          return toolResult(`Too many parallel tasks (${tasks.length}). Maximum is ${MAX_PARALLEL_TASKS}.`);
        }
        for (const t of tasks) {
          if (!findAgent(t.agent)) {
            return toolResult(`Unknown agent: ${t.agent}`);
          }
        }

        // Per-session concurrency cap: clamp MAX_CONCURRENCY to the configured
        // perSession.maxConcurrentSubagents.
        const concurrency = Math.min(
          MAX_CONCURRENCY,
          limits.perSession.maxConcurrentSubagents,
        );

        const results = await mapWithConcurrencyLimit(
          tasks,
          concurrency,
          async (t, index) => {
            const agent = findAgent(t.agent)!;
            const tier = tierFromAgent(agent, t.tier);
            const guard = await preflightDispatch(
              agent,
              t.task,
              limits,
              ctx.cwd,
              "parallel",
              tier,
              parentDepth,
            );
            if (!guard.ok) {
              return {
                success: false,
                output: "",
                usage: emptyUsage(),
                error: guard.result?.content?.[0]?.type === "text"
                  ? (guard.result.content[0] as { text: string }).text
                  : "preflight failed",
                toolCalls: [],
                exit: "error" as const,
                failureReason: "spawn_failed" as const,
                errorClass: "PreflightRejected",
              } satisfies SingleResult;
            }
            const startMs = Date.now();
            const result = await runSingleAgent(
              agent,
              t.task,
              signal!,
              (details) => {
                onUpdate?.({
                  content: [],
                  details: { type: "parallel_progress", index, agent: t.agent, ...details },
                });
              },
              routerConfig,
              t.tier,
              parentDepth,
            );
            emitDispatchEnd(agent, result, startMs);
            if (guard.reservationId) releaseHostBudget(guard.reservationId);
            return result;
          },
        );

        const totalUsage = results.reduce(
          (acc, r) => ({
            input: acc.input + r.usage.input,
            output: acc.output + r.usage.output,
            cacheRead: acc.cacheRead + r.usage.cacheRead,
            cacheWrite: acc.cacheWrite + r.usage.cacheWrite,
            cost: acc.cost + r.usage.cost,
            contextTokens: 0,
            turns: acc.turns + r.usage.turns,
          }),
          emptyUsage(),
        );

        const outputParts = results.map((r, i) => {
          const t = tasks[i];
          const status = r.success ? "completed" : "FAILED";
          return `### ${t.agent} (${status})\n**Task:** ${t.task}\n\n${r.output || r.error || "(no output)"}`;
        });

        return toolResult(`Parallel execution complete (${tasks.length} tasks). ${formatUsageStats(totalUsage)}\n\n${outputParts.join("\n\n---\n\n")}`);
      } else if (params.agent && params.task) {
        const agent = findAgent(params.agent as string);
        if (!agent) {
          return toolResult(`Unknown agent: ${params.agent}`);
        }
        const tier = tierFromAgent(agent, params.tier as string | undefined);
        const guard = await preflightDispatch(
          agent,
          params.task as string,
          limits,
          ctx.cwd,
          "single",
          tier,
          parentDepth,
        );
        if (!guard.ok) return guard.result!;

        const startMs = Date.now();
        const result = await runSingleAgent(
          agent,
          params.task as string,
          ctx.cwd,
          signal,
          (details) => {
            onUpdate?.({
              content: [],
              details: { type: "single_progress", agent: params.agent, ...details },
            });
          },
          routerConfig,
          params.tier as string | undefined,
          parentDepth,
        );
        emitDispatchEnd(agent, result, startMs);
        if (guard.reservationId) releaseHostBudget(guard.reservationId);

        if (!result.success) {
          return toolResult(`Agent "${params.agent}" failed: ${result.error ?? "unknown error"}\n\n${result.output}`);
        }

        return toolResult(`${result.output}\n\n---\n${formatUsageStats(result.usage, result.model)}`);
      } else {
        return toolResult("Invalid parameters. Use one of: { agent, task } for single mode, { tasks: [...] } for parallel, or { chain: [...] } for sequential.");
      }
    },

    renderCall(args: Record<string, unknown>, _theme: unknown) {
      try {
        const { Container, Text } = require("@mariozechner/pi-tui");
        const params = args;

        if (params.chain) {
          const chain = params.chain as Array<{ agent: string; task: string }>;
          return Container(
            { flexDirection: "column" },
            Text({ style: "bold" }, `subagent chain (${chain.length} steps)`),
            ...chain.map((step, i) =>
              Text({}, `  ${i + 1}. ${step.agent}: ${step.task.slice(0, 80)}${step.task.length > 80 ? "..." : ""}`),
            ),
          );
        } else if (params.tasks) {
          const tasks = params.tasks as Array<{ agent: string; task: string }>;
          return Container(
            { flexDirection: "column" },
            Text({ style: "bold" }, `subagent parallel (${tasks.length} tasks)`),
            ...tasks.map((t) =>
              Text({}, `  - ${t.agent}: ${t.task.slice(0, 80)}${t.task.length > 80 ? "..." : ""}`),
            ),
          );
        } else {
          return Container(
            { flexDirection: "column" },
            Text({ style: "bold" }, `subagent → ${params.agent}`),
            Text({}, `  ${String(params.task ?? "").slice(0, 120)}`),
          );
        }
      } catch {
        return undefined;
      }
    },

    renderResult(result: AgentToolResult<unknown>, _options: unknown, theme: unknown) {
      try {
        const { Container, Text, Markdown, Spacer } = require("@mariozechner/pi-tui");
        const { getMarkdownTheme } = require("@mariozechner/pi-coding-agent");
        const mdTheme = getMarkdownTheme(theme);

        const content = result.content;
        if (!content || !Array.isArray(content)) return undefined;

        const textPart = content.find((p: { type: string }) => p.type === "text") as
          | { type: string; text: string }
          | undefined;
        if (!textPart?.text) return undefined;

        const lines = textPart.text.split("\n");
        const summary = lines[0];
        const details = lines.slice(1).join("\n");

        return Container(
          { flexDirection: "column" },
          Text({ style: "bold" }, summary),
          details ? Markdown({ theme: mdTheme }, details) : Spacer({ size: 0 }),
        );
      } catch {
        return undefined;
      }
    },
  });
}
