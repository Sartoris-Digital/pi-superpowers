/**
 * Pure utility functions for the subagent extension.
 *
 * Also hosts the host-budget semaphore (PLAN step 40e) and a few small
 * pure helpers used by the wiring in subagent.ts (killswitch poll interval,
 * baseline-tools-for-protected-agent extraction).
 */

import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Build a standard tool response with text content. */
export function toolResult(text: string): AgentToolResult<undefined> {
  return { content: [{ type: "text", text }], details: undefined };
}

// ---------------------------------------------------------------------------
// Limits config (PLAN step 40e)
// ---------------------------------------------------------------------------

export interface SuperpowersLimits {
  perSession: {
    maxConcurrentSubagents: number;
    maxSubagentDepth: number;
    maxSubagentRuntimeSec: number;
    maxSubagentTokens: number;
  };
  host: {
    hostMaxConcurrentSubagents: number;
    hostMaxRuntimeSecPerHour: number;
    hostMaxTokensPerHour: number;
  };
}

export const DEFAULT_LIMITS: SuperpowersLimits = {
  perSession: {
    maxConcurrentSubagents: 4,
    maxSubagentDepth: 3,
    maxSubagentRuntimeSec: 900,
    maxSubagentTokens: 200_000,
  },
  host: {
    hostMaxConcurrentSubagents: 8,
    hostMaxRuntimeSecPerHour: 7200,
    hostMaxTokensPerHour: 1_000_000,
  },
};

/**
 * Load the limits block from `.pi/superpowers.json` walking up from `projectDir`.
 * Backwards-compat: a v2-shaped limits block without `host`/`perSession` keys
 * is treated as `perSession`.
 */
export function loadLimits(projectDir: string | undefined): SuperpowersLimits {
  const merged: SuperpowersLimits = {
    perSession: { ...DEFAULT_LIMITS.perSession },
    host: { ...DEFAULT_LIMITS.host },
  };
  if (!projectDir) return merged;

  const cfgPath = path.join(projectDir, ".pi", "superpowers.json");
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as Record<string, unknown>;
  } catch {
    return merged;
  }
  const limits = raw.limits as Record<string, unknown> | undefined;
  if (!limits || typeof limits !== "object") return merged;

  const perSession = (limits.perSession ?? null) as Record<string, unknown> | null;
  const host = (limits.host ?? null) as Record<string, unknown> | null;
  // v2 compat: keys living directly under `limits` count as perSession.
  const flat = !perSession && !host ? limits : null;

  const pickNum = (src: Record<string, unknown> | null, key: string, fallback: number): number => {
    if (!src) return fallback;
    const v = src[key];
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback;
  };

  merged.perSession.maxConcurrentSubagents = pickNum(
    perSession ?? flat,
    "maxConcurrentSubagents",
    merged.perSession.maxConcurrentSubagents,
  );
  merged.perSession.maxSubagentDepth = pickNum(
    perSession ?? flat,
    "maxSubagentDepth",
    merged.perSession.maxSubagentDepth,
  );
  merged.perSession.maxSubagentRuntimeSec = pickNum(
    perSession ?? flat,
    "maxSubagentRuntimeSec",
    merged.perSession.maxSubagentRuntimeSec,
  );
  merged.perSession.maxSubagentTokens = pickNum(
    perSession ?? flat,
    "maxSubagentTokens",
    merged.perSession.maxSubagentTokens,
  );

  merged.host.hostMaxConcurrentSubagents = pickNum(
    host,
    "hostMaxConcurrentSubagents",
    merged.host.hostMaxConcurrentSubagents,
  );
  merged.host.hostMaxRuntimeSecPerHour = pickNum(
    host,
    "hostMaxRuntimeSecPerHour",
    merged.host.hostMaxRuntimeSecPerHour,
  );
  merged.host.hostMaxTokensPerHour = pickNum(
    host,
    "hostMaxTokensPerHour",
    merged.host.hostMaxTokensPerHour,
  );

  return merged;
}

// ---------------------------------------------------------------------------
// Host budget semaphore (PLAN step 40e)
// ---------------------------------------------------------------------------

export interface HostBudgetReservation {
  pid: number;
  agent: string;
  tokens_reserved: number;
  runtime_sec: number;
  reserved_at: string;
  expires_at: string;
  /** Random correlation id so we can target a single reservation for release. */
  reservation_id: string;
}

interface HourlyWindowTotals {
  /** ISO timestamp marking the start of the rolling window. */
  window_start: string;
  dispatches: number;
  runtime_sec: number;
  tokens: number;
}

interface HostBudgetFile {
  active_reservations: HostBudgetReservation[];
  totals_since: string;
  totals_running_window: {
    last_hour: HourlyWindowTotals;
  };
}

const HOST_BUDGET_FILE = "superpowers-host-budget.json";
const HOST_BUDGET_LOCK = "superpowers-host-budget.json.lock";
const LOCK_RETRY_MS = 20;
const LOCK_TIMEOUT_MS = 3000;
const LOCK_STALE_MS = 10_000;

function hostStateDir(): string {
  return path.join(os.homedir(), ".pi", "state");
}

function hostBudgetPath(): string {
  return path.join(hostStateDir(), HOST_BUDGET_FILE);
}

function hostBudgetLockPath(): string {
  return path.join(hostStateDir(), HOST_BUDGET_LOCK);
}

function emptyBudgetFile(): HostBudgetFile {
  const now = new Date().toISOString();
  return {
    active_reservations: [],
    totals_since: now,
    totals_running_window: {
      last_hour: {
        window_start: now,
        dispatches: 0,
        runtime_sec: 0,
        tokens: 0,
      },
    },
  };
}

function isHostBudgetFile(v: unknown): v is HostBudgetFile {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return Array.isArray(o.active_reservations) && typeof o.totals_since === "string";
}

function readBudgetFile(): HostBudgetFile {
  const fp = hostBudgetPath();
  if (!fs.existsSync(fp)) return emptyBudgetFile();
  try {
    const raw = JSON.parse(fs.readFileSync(fp, "utf-8")) as unknown;
    if (isHostBudgetFile(raw)) return raw;
  } catch {
    // fall through
  }
  return emptyBudgetFile();
}

function writeBudgetFileAtomic(data: HostBudgetFile): void {
  const dir = hostStateDir();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const fp = hostBudgetPath();
  const tmp = `${fp}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(data, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, fp);
}

function acquireBudgetLock(): boolean {
  const dir = hostStateDir();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const lp = hostBudgetLockPath();
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(
        lp,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
        0o600,
      );
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(lp);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lp);
          continue;
        }
      } catch {
        // lock removed between checks
      }
      const start = Date.now();
      while (Date.now() - start < LOCK_RETRY_MS) {
        /* spin */
      }
    }
  }
  return false;
}

function releaseBudgetLock(): void {
  try {
    fs.unlinkSync(hostBudgetLockPath());
  } catch {
    // already gone
  }
}

/**
 * Expire reservations whose `expires_at` is in the past relative to `now`.
 * Returns a new file object — does not mutate the input.
 */
export function expireStaleReservations(
  file: HostBudgetFile,
  now: number = Date.now(),
): HostBudgetFile {
  const live: HostBudgetReservation[] = [];
  for (const r of file.active_reservations) {
    const exp = Date.parse(r.expires_at);
    if (!Number.isFinite(exp) || exp > now) {
      live.push(r);
    }
  }
  return {
    ...file,
    active_reservations: live,
  };
}

function rollWindowIfNeeded(
  file: HostBudgetFile,
  now: number = Date.now(),
): HostBudgetFile {
  const start = Date.parse(file.totals_running_window.last_hour.window_start);
  if (!Number.isFinite(start) || now - start >= 3600_000) {
    return {
      ...file,
      totals_running_window: {
        last_hour: {
          window_start: new Date(now).toISOString(),
          dispatches: 0,
          runtime_sec: 0,
          tokens: 0,
        },
      },
    };
  }
  return file;
}

export interface BudgetAcquireRequest {
  agent: string;
  tokensReserved: number;
  runtimeSec: number;
}

export type BudgetAcquireResult =
  | { ok: true; reservation: HostBudgetReservation }
  | {
      ok: false;
      reason:
        | "lock_unavailable"
        | "host_concurrency"
        | "host_runtime_hour"
        | "host_tokens_hour";
      limit_name: string;
      limit_value: number;
      attempted: number;
    };

/**
 * Atomically reserve host-budget capacity for a single subagent dispatch.
 * Lock acquisition is via O_EXCL lockfile; writes are tmp+fsync+rename.
 * Stale reservations (expires_at < now) are purged on every read.
 */
export function acquireHostBudget(
  req: BudgetAcquireRequest,
  limits: SuperpowersLimits,
  nowMs: number = Date.now(),
): BudgetAcquireResult {
  if (!acquireBudgetLock()) {
    return {
      ok: false,
      reason: "lock_unavailable",
      limit_name: "hostBudgetLock",
      limit_value: 0,
      attempted: 1,
    };
  }
  try {
    let file = readBudgetFile();
    file = expireStaleReservations(file, nowMs);
    file = rollWindowIfNeeded(file, nowMs);

    const activeCount = file.active_reservations.length;
    if (activeCount + 1 > limits.host.hostMaxConcurrentSubagents) {
      // Persist purged reservations so a crashed session releases capacity even
      // when we fail this attempt.
      writeBudgetFileAtomic(file);
      return {
        ok: false,
        reason: "host_concurrency",
        limit_name: "hostMaxConcurrentSubagents",
        limit_value: limits.host.hostMaxConcurrentSubagents,
        attempted: activeCount + 1,
      };
    }
    const w = file.totals_running_window.last_hour;
    if (w.runtime_sec + req.runtimeSec > limits.host.hostMaxRuntimeSecPerHour) {
      writeBudgetFileAtomic(file);
      return {
        ok: false,
        reason: "host_runtime_hour",
        limit_name: "hostMaxRuntimeSecPerHour",
        limit_value: limits.host.hostMaxRuntimeSecPerHour,
        attempted: w.runtime_sec + req.runtimeSec,
      };
    }
    if (w.tokens + req.tokensReserved > limits.host.hostMaxTokensPerHour) {
      writeBudgetFileAtomic(file);
      return {
        ok: false,
        reason: "host_tokens_hour",
        limit_name: "hostMaxTokensPerHour",
        limit_value: limits.host.hostMaxTokensPerHour,
        attempted: w.tokens + req.tokensReserved,
      };
    }

    const reservedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + (req.runtimeSec + 60) * 1000).toISOString();
    const reservation: HostBudgetReservation = {
      pid: process.pid,
      agent: req.agent,
      tokens_reserved: req.tokensReserved,
      runtime_sec: req.runtimeSec,
      reserved_at: reservedAt,
      expires_at: expiresAt,
      reservation_id: `r-${nowMs}-${Math.random().toString(36).slice(2, 10)}`,
    };
    file.active_reservations.push(reservation);
    file.totals_running_window.last_hour = {
      window_start: w.window_start,
      dispatches: w.dispatches + 1,
      runtime_sec: w.runtime_sec + req.runtimeSec,
      tokens: w.tokens + req.tokensReserved,
    };
    writeBudgetFileAtomic(file);
    return { ok: true, reservation };
  } finally {
    releaseBudgetLock();
  }
}

/**
 * Release a previously-acquired reservation. No-op if the reservation is no
 * longer in the file (e.g. it expired between acquire and release).
 */
export function releaseHostBudget(reservationId: string): void {
  if (!acquireBudgetLock()) return;
  try {
    let file = readBudgetFile();
    file = expireStaleReservations(file);
    const before = file.active_reservations.length;
    file.active_reservations = file.active_reservations.filter(
      (r) => r.reservation_id !== reservationId,
    );
    if (file.active_reservations.length !== before) {
      writeBudgetFileAtomic(file);
    }
  } finally {
    releaseBudgetLock();
  }
}

/**
 * Read the host-budget file (purged of expired reservations).
 * Exported for tests.
 */
export function readHostBudget(nowMs: number = Date.now()): HostBudgetFile {
  const file = readBudgetFile();
  return expireStaleReservations(file, nowMs);
}

// ---------------------------------------------------------------------------
// Killswitch poll interval (PLAN step 40f)
// ---------------------------------------------------------------------------

/** Default interval for hot killswitch polling during long-running dispatches. */
export const KILLSWITCH_POLL_INTERVAL_MS = 5000;

// ---------------------------------------------------------------------------
// Baseline tools for protected agents
// ---------------------------------------------------------------------------

/**
 * Parse the `tools:` field from a raw agent .md file. Returns null if not
 * present. Supports both `tools: read, bash` and `tools: [read, bash]`.
 */
export function parseAgentTools(agentFileContent: string): string[] | null {
  const fm = agentFileContent.match(/^---\n([\s\S]*?)\n---/);
  if (!fm) return null;
  const block = fm[1];
  const line = block.split("\n").find((l) => l.trim().startsWith("tools:"));
  if (!line) return null;
  const raw = line.slice(line.indexOf(":") + 1).trim();
  // Strip surrounding [] if present
  const stripped = raw.replace(/^\[/, "").replace(/\]$/, "");
  return stripped
    .split(",")
    .map((t) => t.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

export interface Message {
  role: string;
  content: Array<{ type: string; text?: string; name?: string; arguments?: Record<string, unknown> }>;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cost?: { total?: number };
    totalTokens?: number;
  };
  model?: string;
  stopReason?: string;
  errorMessage?: string;
}

export interface UsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
  turns: number;
}

/** Create a zeroed-out usage stats object */
export function emptyUsage(): UsageStats {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
}

/**
 * Build CLI args array for a pi subprocess.
 * Always includes: --mode json -p --no-session
 * Optionally includes: --model, --tools
 *
 * Note: --prompt-file was removed in Pi 0.65. System prompts are now passed via
 * --append-system-prompt and the task is passed as a positional argument.
 */
export function buildAgentArgs(options: {
  model: string | undefined;
  tools: string[] | undefined;
}): string[] {
  const args = ["--mode", "json", "-p", "--no-session"];
  if (options.model) args.push("--model", options.model);
  if (options.tools && options.tools.length > 0) args.push("--tools", options.tools.join(","));
  return args;
}

/**
 * Write a prompt to a temporary file for passing to pi subprocess.
 * Returns the temp directory and file path for cleanup.
 */
export function writePromptToTempFile(
  agentName: string,
  prompt: string,
): { dir: string; filePath: string } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
  const safeName = agentName.replace(/[^\w.-]+/g, "_");
  const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
  fs.writeFileSync(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
  return { dir: tmpDir, filePath };
}

/**
 * Work-stealing concurrency pool.
 * Processes items with at most `concurrency` concurrent invocations of `fn`.
 * Returns results in the same order as input items.
 */
export async function mapWithConcurrencyLimit<TIn, TOut>(
  items: TIn[],
  concurrency: number,
  fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results: TOut[] = new Array(items.length);
  let nextIndex = 0;
  const workers = new Array(limit).fill(null).map(async () => {
    while (true) {
      const current = nextIndex++;
      if (current >= items.length) return;
      results[current] = await fn(items[current], current);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Extract the last assistant text content from a messages array.
 */
export function getFinalOutput(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "assistant") {
      for (const part of msg.content) {
        if (part.type === "text" && part.text) return part.text;
      }
    }
  }
  return "";
}

/** Format a token count for human readability */
export function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1000000).toFixed(1)}M`;
}

/** Format a complete usage stats object into a summary string */
export function formatUsageStats(
  usage: UsageStats,
  model?: string,
): string {
  const parts: string[] = [];
  if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
  if (usage.input) parts.push(`\u2191${formatTokens(usage.input)}`);
  if (usage.output) parts.push(`\u2193${formatTokens(usage.output)}`);
  if (usage.cacheRead) parts.push(`R${formatTokens(usage.cacheRead)}`);
  if (usage.cacheWrite) parts.push(`W${formatTokens(usage.cacheWrite)}`);
  if (usage.cost) parts.push(`$${usage.cost.toFixed(4)}`);
  if (usage.contextTokens && usage.contextTokens > 0) {
    parts.push(`ctx:${formatTokens(usage.contextTokens)}`);
  }
  if (model) parts.push(model);
  return parts.join(" ");
}
