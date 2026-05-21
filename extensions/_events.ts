/**
 * Schema-bounded NDJSON event emitter for pi-superpowers (PLAN.md step 40d).
 *
 * Sink: ~/.pi/logs/superpowers/<session_id>.ndjson (one file per Pi process,
 * O_APPEND, no fsync per line). Writes are best-effort nonblocking.
 *
 * See docs/EVENT-LOG.md for the canonical schema spec this module implements.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";

// ---------------------------------------------------------------------------
// Closed enums
// ---------------------------------------------------------------------------

/** All allowed event names, dot-namespaced. */
export type EventName =
  | "bootstrap.injected"
  | "bootstrap.skipped_resume"
  | "bootstrap.peer_check_failed"
  | "subagent.dispatched"
  | "subagent.completed"
  | "subagent.failed"
  | "subagent.budget_exceeded"
  | "subagent.version_skew_detected"
  | "subagent.killswitch_active"
  | "override.allowed"
  | "override.prompt_shown"
  | "override.rejected_schema"
  | "override.rejected_noninteractive"
  | "schema.legacy_config_found"
  | "schema.validation_failed"
  | "drift.check_started"
  | "drift.divergence_detected"
  | "worktree.created"
  | "worktree.removed"
  | "persistence.iteration"
  | "persistence.cap_hit"
  | "extension.peer_check_failed"
  | "log.heartbeat";

/** Event categories (info | migration | regression | security). */
export type EventCategory = "info" | "migration" | "regression" | "security";

/** Low-cardinality subject kinds. */
export type SubjectKind =
  | "subagent"
  | "skill"
  | "extension"
  | "override"
  | "worktree"
  | "peer"
  | "host"
  | "loop"
  | "cli";

/** `<kind>:<name>` low-cardinality subject string. */
export type EventSubject = `${SubjectKind}:${string}`;

const SUBJECT_KINDS: ReadonlySet<SubjectKind> = new Set([
  "subagent",
  "skill",
  "extension",
  "override",
  "worktree",
  "peer",
  "host",
  "loop",
  "cli",
]);

// ---------------------------------------------------------------------------
// Field schema (per-event field definitions; unknown fields dropped silently)
// ---------------------------------------------------------------------------

type FieldType = "string" | "number" | "boolean";

interface FieldSpec {
  /** Type tag for runtime validation. */
  type: FieldType;
  /** If true, must be present for the event to be written. */
  required: boolean;
  /** Optional closed-set enum for string fields. */
  enum?: readonly string[];
  /** Optional allow-null (for fields like peer_version_installed). */
  allowNull?: boolean;
}

interface EventSpec {
  category: EventCategory;
  /** Allowed subject kinds for this event. */
  subjectKinds: readonly SubjectKind[];
  /** Declared event-specific fields (envelope fields applied separately). */
  fields: Record<string, FieldSpec>;
}

const EVENT_SPECS: Record<EventName, EventSpec> = {
  "bootstrap.injected": {
    category: "info",
    subjectKinds: ["extension"],
    fields: {
      bootstrap_content_sha256: { type: "string", required: true },
      injection_point: {
        type: "string",
        required: true,
        enum: ["before_agent_start", "first_user_message"],
      },
      pi_version: { type: "string", required: true },
    },
  },
  "bootstrap.skipped_resume": {
    category: "info",
    subjectKinds: ["extension"],
    fields: {
      reason: {
        type: "string",
        required: true,
        enum: ["already_in_conversation", "resume_with_history", "compaction"],
      },
    },
  },
  "bootstrap.peer_check_failed": {
    category: "regression",
    subjectKinds: ["peer"],
    fields: {
      peer_name: { type: "string", required: true },
      peer_version_installed: { type: "string", required: true, allowNull: true },
      peer_version_required: { type: "string", required: true },
    },
  },
  "subagent.dispatched": {
    category: "info",
    subjectKinds: ["subagent"],
    fields: {
      mode: { type: "string", required: true, enum: ["single", "parallel", "chain"] },
      tier: { type: "string", required: true, enum: ["fast", "standard", "reasoning"] },
      parent_depth: { type: "number", required: true },
      tokens_reserved: { type: "number", required: true },
    },
  },
  "subagent.completed": {
    category: "info",
    subjectKinds: ["subagent"],
    fields: {
      duration_ms: { type: "number", required: true },
      tokens_used: { type: "number", required: true },
      exit: { type: "string", required: true, enum: ["ok", "error", "timeout"] },
    },
  },
  "subagent.failed": {
    // Category varies based on reason; default regression, callers may emit
    // with category override via the future-proof path (not exposed yet).
    category: "regression",
    subjectKinds: ["subagent"],
    fields: {
      reason: {
        type: "string",
        required: true,
        enum: ["spawn_failed", "exit_nonzero", "timeout", "cancelled"],
      },
      error_class: { type: "string", required: true },
    },
  },
  "subagent.budget_exceeded": {
    category: "regression",
    subjectKinds: ["subagent", "host"],
    fields: {
      scope: { type: "string", required: true, enum: ["session", "host"] },
      limit_name: { type: "string", required: true },
      limit_value: { type: "number", required: true },
      attempted: { type: "number", required: true },
    },
  },
  "subagent.version_skew_detected": {
    category: "regression",
    subjectKinds: ["subagent"],
    fields: {
      parent_version: { type: "string", required: true },
      child_version: { type: "string", required: true },
      parent_path: { type: "string", required: true },
      child_path: { type: "string", required: true },
    },
  },
  "subagent.killswitch_active": {
    category: "security",
    subjectKinds: ["subagent"],
    fields: {
      killswitch_mode: { type: "string", required: true, enum: ["safe", "disabled"] },
    },
  },
  "override.allowed": {
    category: "info",
    subjectKinds: ["override"],
    fields: {
      agent_name: { type: "string", required: true },
      override_source: { type: "string", required: true, enum: ["project", "user"] },
      content_hash_sha256: { type: "string", required: true },
      allowlist_match: { type: "boolean", required: true },
    },
  },
  "override.prompt_shown": {
    category: "info",
    subjectKinds: ["override"],
    fields: {
      agent_name: { type: "string", required: true },
      override_source: { type: "string", required: true, enum: ["project", "user"] },
    },
  },
  "override.rejected_schema": {
    category: "security",
    subjectKinds: ["override"],
    fields: {
      agent_name: { type: "string", required: true },
      override_source: { type: "string", required: true, enum: ["project", "user"] },
      violation: {
        type: "string",
        required: true,
        enum: ["widened_tools", "unknown_field", "off_table_model"],
      },
    },
  },
  "override.rejected_noninteractive": {
    category: "security",
    subjectKinds: ["override"],
    fields: {
      agent_name: { type: "string", required: true },
      override_source: { type: "string", required: true, enum: ["project", "user"] },
      content_hash_sha256: { type: "string", required: true },
    },
  },
  "schema.legacy_config_found": {
    category: "migration",
    subjectKinds: ["cli", "extension"],
    fields: {
      file_basename: { type: "string", required: true },
      legacy_key: { type: "string", required: true },
      fix_available: { type: "boolean", required: true },
    },
  },
  "schema.validation_failed": {
    category: "regression",
    subjectKinds: ["extension", "cli"],
    fields: {
      file_basename: { type: "string", required: true },
      schema_name: { type: "string", required: true },
      violation_count: { type: "number", required: true },
    },
  },
  "drift.check_started": {
    category: "info",
    subjectKinds: ["cli"],
    fields: {
      mode: { type: "string", required: true, enum: ["online", "offline"] },
      head_sha: { type: "string", required: true },
    },
  },
  "drift.divergence_detected": {
    category: "info",
    subjectKinds: ["cli"],
    fields: {
      tracked_skills_changed: { type: "number", required: true },
      new_upstream_skills: { type: "number", required: true },
    },
  },
  "worktree.created": {
    category: "info",
    subjectKinds: ["worktree"],
    fields: {
      via: { type: "string", required: true, enum: ["native_pi", "git_worktree"] },
      branch: { type: "string", required: true },
    },
  },
  "worktree.removed": {
    category: "info",
    subjectKinds: ["worktree"],
    fields: {
      via: { type: "string", required: true, enum: ["git_worktree_remove"] },
    },
  },
  "persistence.iteration": {
    category: "info",
    subjectKinds: ["loop"],
    fields: {
      loop_id: { type: "string", required: true },
      iteration: { type: "number", required: true },
      max_iterations: { type: "number", required: true },
    },
  },
  "persistence.cap_hit": {
    category: "regression",
    subjectKinds: ["loop"],
    fields: {
      loop_id: { type: "string", required: true },
      iterations_run: { type: "number", required: true },
      cap: { type: "number", required: true },
    },
  },
  "extension.peer_check_failed": {
    category: "regression",
    subjectKinds: ["extension"],
    fields: {
      extension_name: { type: "string", required: true },
      peer_name: { type: "string", required: true },
      peer_version_installed: { type: "string", required: true, allowNull: true },
      peer_version_required: { type: "string", required: true },
    },
  },
  "log.heartbeat": {
    category: "info",
    subjectKinds: ["extension"],
    fields: {
      disk_free_bytes: { type: "number", required: true },
      log_dir_bytes: { type: "number", required: true },
      write_errors_since_last: { type: "number", required: true },
      sink_disabled: { type: "boolean", required: true },
    },
  },
};

const KNOWN_EVENT_NAMES: ReadonlySet<string> = new Set(Object.keys(EVENT_SPECS));

// ---------------------------------------------------------------------------
// Sink state
// ---------------------------------------------------------------------------

interface Limits {
  eventLogMaxFileBytes: number;
  eventLogMaxBytes: number;
  eventLogRetentionDays: number;
}

const DEFAULT_LIMITS: Limits = {
  eventLogMaxFileBytes: 10 * 1024 * 1024, // 10 MiB
  eventLogMaxBytes: 100 * 1024 * 1024, // 100 MiB
  eventLogRetentionDays: 14,
};

interface SinkState {
  sessionId: string;
  logDir: string;
  currentPath: string;
  currentRotation: number;
  fd: number | null;
  disabled: boolean;
  warnedFailure: boolean;
  writeErrorsSinceLastHeartbeat: number;
  limits: Limits;
  baseDir: string; // resolved root for $HOME-style redaction
  heartbeatTimer: NodeJS.Timeout | null;
}

let sinkState: SinkState | null = null;

/**
 * Resolve session ID from env, else generate a fresh UUID per process.
 * Exported for tests.
 */
function resolveSessionId(): string {
  return (
    process.env.CLAUDE_SESSION_ID ||
    process.env.CLAUDECODE_SESSION_ID ||
    process.env.PI_SESSION_ID ||
    crypto.randomUUID()
  );
}

function resolveLogRoot(): string {
  // Allow override via env for tests; default to ~/.pi/logs/superpowers
  return (
    process.env.PI_SUPERPOWERS_LOG_DIR ||
    path.join(os.homedir(), ".pi", "logs", "superpowers")
  );
}

function loadLimits(): Limits {
  const env = process.env;
  const parseInt10 = (s: string | undefined, fallback: number): number => {
    if (!s) return fallback;
    const n = parseInt(s, 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  return {
    eventLogMaxFileBytes: parseInt10(
      env.PI_SUPERPOWERS_LOG_MAX_FILE_BYTES,
      DEFAULT_LIMITS.eventLogMaxFileBytes,
    ),
    eventLogMaxBytes: parseInt10(
      env.PI_SUPERPOWERS_LOG_MAX_BYTES,
      DEFAULT_LIMITS.eventLogMaxBytes,
    ),
    eventLogRetentionDays: parseInt10(
      env.PI_SUPERPOWERS_LOG_RETENTION_DAYS,
      DEFAULT_LIMITS.eventLogRetentionDays,
    ),
  };
}

function initSink(): SinkState {
  if (sinkState) return sinkState;
  const sessionId = resolveSessionId();
  const logDir = resolveLogRoot();
  const limits = loadLimits();
  const state: SinkState = {
    sessionId,
    logDir,
    currentPath: path.join(logDir, `${sessionId}.ndjson`),
    currentRotation: 0,
    fd: null,
    disabled: false,
    warnedFailure: false,
    writeErrorsSinceLastHeartbeat: 0,
    limits,
    baseDir: os.homedir(),
    heartbeatTimer: null,
  };
  sinkState = state;
  try {
    fs.mkdirSync(logDir, { recursive: true });
  } catch (err) {
    handleSinkFailure(state, err);
    return state;
  }
  // Run retention scan on first init.
  try {
    runRetentionScan(state);
  } catch {
    // Retention is best-effort; failure should not poison the sink.
  }
  return state;
}

function handleSinkFailure(state: SinkState, err: unknown): void {
  state.disabled = true;
  state.writeErrorsSinceLastHeartbeat += 1;
  if (!state.warnedFailure) {
    state.warnedFailure = true;
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code: unknown }).code)
        : "unknown";
    process.stderr.write(
      `[pi-superpowers] event log sink disabled (${code}); continuing best-effort\n`,
    );
  }
}

function openCurrentFd(state: SinkState): number | null {
  if (state.fd !== null) return state.fd;
  try {
    const fd = fs.openSync(
      state.currentPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND,
      0o600,
    );
    state.fd = fd;
    return fd;
  } catch (err) {
    handleSinkFailure(state, err);
    return null;
  }
}

function closeFd(state: SinkState): void {
  if (state.fd !== null) {
    try {
      fs.closeSync(state.fd);
    } catch {
      // ignore
    }
    state.fd = null;
  }
}

function statSize(p: string): number {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
}

function rotateIfNeeded(state: SinkState, nextWriteBytes: number): void {
  if (state.disabled) return;
  const size = statSize(state.currentPath);
  if (size + nextWriteBytes <= state.limits.eventLogMaxFileBytes) return;
  // Rotate.
  closeFd(state);
  state.currentRotation += 1;
  state.currentPath = path.join(
    state.logDir,
    `${state.sessionId}-${state.currentRotation}.ndjson`,
  );
}

// ---------------------------------------------------------------------------
// Retention scan (age cap, per-dir cap)
// ---------------------------------------------------------------------------

interface LogFileInfo {
  fullPath: string;
  basename: string;
  size: number;
  mtimeMs: number;
}

function listLogFiles(logDir: string): LogFileInfo[] {
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(logDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: LogFileInfo[] = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    if (!e.name.endsWith(".ndjson")) continue;
    const fullPath = path.join(logDir, e.name);
    try {
      const st = fs.statSync(fullPath);
      out.push({
        fullPath,
        basename: e.name,
        size: st.size,
        mtimeMs: st.mtimeMs,
      });
    } catch {
      // ignore
    }
  }
  return out;
}

function runRetentionScan(state: SinkState): void {
  const files = listLogFiles(state.logDir);
  const now = Date.now();
  const ageCutoff = now - state.limits.eventLogRetentionDays * 24 * 60 * 60 * 1000;

  // 1) Age cap.
  for (const f of files) {
    if (f.mtimeMs < ageCutoff) {
      try {
        fs.unlinkSync(f.fullPath);
      } catch {
        // ignore
      }
    }
  }

  // 2) Dir cap: delete oldest first until under limit.
  const remaining = listLogFiles(state.logDir).sort((a, b) => a.mtimeMs - b.mtimeMs);
  let totalSize = remaining.reduce((acc, f) => acc + f.size, 0);
  while (totalSize > state.limits.eventLogMaxBytes && remaining.length > 0) {
    const oldest = remaining.shift();
    if (!oldest) break;
    // Don't delete our currently active file mid-write.
    if (oldest.fullPath === state.currentPath) continue;
    try {
      fs.unlinkSync(oldest.fullPath);
      totalSize -= oldest.size;
    } catch {
      break;
    }
  }
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

/**
 * Redact a single string value (layers applied in order):
 * 1. Strings under $HOME → replace prefix with `~` (preserves relative structure)
 * 2. Other absolute paths → basename only
 * 3. Strings longer than 64 chars that are NOT already hex(64) → sha256 prefix
 *    (defense against accidentally writing prompts / long secrets)
 */
function redactString(value: string, homeDir: string): string {
  // Layer 1: $HOME prefix → ~ (run first so long home paths don't get hashed)
  const homeWithSep = homeDir.endsWith(path.sep) ? homeDir : homeDir + path.sep;
  let v = value;
  if (v === homeDir) {
    v = "~";
  } else if (v.startsWith(homeWithSep)) {
    v = "~" + path.sep + v.slice(homeWithSep.length);
  } else if (path.isAbsolute(v)) {
    // Layer 2: other absolute paths → basename only
    v = path.basename(v);
  }
  // Layer 3: long strings remaining after path redaction → hash
  if (v.length > 64 && !/^[0-9a-f]{64}$/.test(v)) {
    return `sha256:${crypto.createHash("sha256").update(v).digest("hex").slice(0, 16)}`;
  }
  return v;
}

function redactFieldValue(v: unknown, homeDir: string): unknown {
  if (typeof v === "string") return redactString(v, homeDir);
  if (typeof v === "number" || typeof v === "boolean" || v === null) return v;
  // Drop anything else (arrays, nested objects) at this layer — schema
  // bounding should already have stripped them, but defense in depth.
  return undefined;
}

// ---------------------------------------------------------------------------
// Schema-bounded build & validation
// ---------------------------------------------------------------------------

function isValidSubject(spec: EventSpec, subject: string): boolean {
  const colonIdx = subject.indexOf(":");
  if (colonIdx <= 0) return false;
  const kind = subject.slice(0, colonIdx) as SubjectKind;
  if (!SUBJECT_KINDS.has(kind)) return false;
  return spec.subjectKinds.includes(kind);
}

interface BuildResult {
  ok: boolean;
  record?: Record<string, unknown>;
}

function buildEventRecord(
  eventName: EventName,
  fields: Record<string, unknown>,
  state: SinkState,
): BuildResult {
  const spec = EVENT_SPECS[eventName];
  if (!spec) return { ok: false };

  const subject = fields.subject;
  if (typeof subject !== "string" || !isValidSubject(spec, subject)) {
    return { ok: false };
  }

  // Build schema-bounded record. Envelope first.
  const record: Record<string, unknown> = {
    ts: new Date().toISOString(),
    session_id: state.sessionId,
    event: eventName,
    category: spec.category,
    subject,
  };

  // Process each declared field; drop everything else.
  for (const [fieldName, fieldSpec] of Object.entries(spec.fields)) {
    const raw = fields[fieldName];
    if (raw === undefined) {
      if (fieldSpec.required) return { ok: false };
      continue;
    }
    if (raw === null) {
      if (!fieldSpec.allowNull) return { ok: false };
      record[fieldName] = null;
      continue;
    }
    if (typeof raw !== fieldSpec.type) return { ok: false };
    if (fieldSpec.enum && typeof raw === "string" && !fieldSpec.enum.includes(raw)) {
      return { ok: false };
    }
    const redacted = redactFieldValue(raw, state.baseDir);
    if (redacted === undefined) {
      if (fieldSpec.required) return { ok: false };
      continue;
    }
    record[fieldName] = redacted;
  }

  return { ok: true, record };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Emit a structured event to the per-session NDJSON sink.
 *
 * Never throws. Silently drops events that fail schema validation. Best-effort
 * nonblocking writes; on persistent failure disables the sink for the session.
 */
export function emitEvent(eventName: EventName, fields: Record<string, unknown>): void {
  if (!KNOWN_EVENT_NAMES.has(eventName)) return;
  const state = initSink();
  if (state.disabled) return;

  const built = buildEventRecord(eventName, fields, state);
  if (!built.ok || !built.record) return;

  let line: string;
  try {
    line = JSON.stringify(built.record) + "\n";
  } catch {
    return;
  }
  const buf = Buffer.from(line, "utf8");

  rotateIfNeeded(state, buf.length);
  const fd = openCurrentFd(state);
  if (fd === null) return;
  try {
    fs.writeSync(fd, buf);
  } catch (err) {
    closeFd(state);
    handleSinkFailure(state, err);
  }
}

/**
 * Start the log.heartbeat auto-emitter at the given interval (seconds).
 * Uses unref()'d setInterval so it never keeps the process alive.
 */
export function startHeartbeat(intervalSec: number = 300): void {
  const state = initSink();
  if (state.heartbeatTimer) return;
  const intervalMs = Math.max(1, Math.floor(intervalSec * 1000));
  const tick = (): void => {
    const current = sinkState;
    if (!current) return;
    const dirBytes = listLogFiles(current.logDir).reduce((a, f) => a + f.size, 0);
    const diskFree = computeDiskFree(current.logDir);
    const errs = current.writeErrorsSinceLastHeartbeat;
    current.writeErrorsSinceLastHeartbeat = 0;
    emitEvent("log.heartbeat", {
      subject: "extension:event-log",
      disk_free_bytes: diskFree,
      log_dir_bytes: dirBytes,
      write_errors_since_last: errs,
      sink_disabled: current.disabled,
    });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  state.heartbeatTimer = timer;
}

/** Stop the heartbeat timer if running. */
export function stopHeartbeat(): void {
  const state = sinkState;
  if (!state || !state.heartbeatTimer) return;
  clearInterval(state.heartbeatTimer);
  state.heartbeatTimer = null;
}

function computeDiskFree(targetDir: string): number {
  try {
    // statfs is available on Node 18+ but only on Linux/macOS.
    const stat = (fs as unknown as { statfsSync?: (p: string) => { bavail: bigint; bsize: bigint } }).statfsSync;
    if (typeof stat === "function") {
      const s = stat(targetDir);
      return Number(s.bavail * s.bsize);
    }
  } catch {
    // ignore
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Aggregation (`superpowers status --json`)
// ---------------------------------------------------------------------------

export interface StatusReport {
  schema_version: 1;
  ts_generated: string;
  window: { since: string | null; until: string };
  sessions: Array<{ session_id: string; started_at: string; events_total: number }>;
  health: {
    sessions_total: number;
    sessions_with_heartbeat: number;
    sessions_with_disabled_sink: number;
    last_heartbeat_age_sec: number | null;
  };
  events_by_category: Record<EventCategory, number>;
  events_by_name: Record<string, number>;
}

interface ParsedLine {
  ts?: string;
  session_id?: string;
  event?: string;
  category?: EventCategory;
  sink_disabled?: boolean;
}

function tolerantParseNdjson(filePath: string): ParsedLine[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return [];
  }
  const out: ParsedLine[] = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object") out.push(obj as ParsedLine);
    } catch {
      // tolerate partial / truncated lines (best-effort NDJSON)
    }
  }
  return out;
}

/**
 * Walk the log dir and aggregate counts per category × event across all sessions.
 *
 * Optional filters: `since` (ISO datetime) and `sessionId` (one file only).
 */
export function aggregateStatus(opts: { since?: string; sessionId?: string } = {}): StatusReport {
  const logDir = resolveLogRoot();
  const sinceMs = opts.since ? Date.parse(opts.since) : NaN;
  const sinceFilter = Number.isFinite(sinceMs) ? sinceMs : null;

  const files = listLogFiles(logDir);
  const perSession = new Map<
    string,
    {
      started_at: string;
      events_total: number;
      had_heartbeat: boolean;
      sink_disabled: boolean;
      last_heartbeat_ms: number | null;
    }
  >();
  const eventsByCategory: Record<EventCategory, number> = {
    info: 0,
    migration: 0,
    regression: 0,
    security: 0,
  };
  const eventsByName: Record<string, number> = {};

  for (const f of files) {
    if (opts.sessionId && !f.basename.startsWith(opts.sessionId)) continue;
    const lines = tolerantParseNdjson(f.fullPath);
    for (const line of lines) {
      if (!line.event || !line.ts) continue;
      const tMs = Date.parse(line.ts);
      if (sinceFilter !== null && Number.isFinite(tMs) && tMs < sinceFilter) continue;
      const sid = line.session_id ?? "unknown";
      let bucket = perSession.get(sid);
      if (!bucket) {
        bucket = {
          started_at: line.ts,
          events_total: 0,
          had_heartbeat: false,
          sink_disabled: false,
          last_heartbeat_ms: null,
        };
        perSession.set(sid, bucket);
      }
      bucket.events_total += 1;
      if (Date.parse(bucket.started_at) > tMs) bucket.started_at = line.ts;
      if (line.event === "log.heartbeat") {
        bucket.had_heartbeat = true;
        if (line.sink_disabled === true) bucket.sink_disabled = true;
        if (Number.isFinite(tMs)) {
          bucket.last_heartbeat_ms =
            bucket.last_heartbeat_ms === null ? tMs : Math.max(bucket.last_heartbeat_ms, tMs);
        }
      }
      if (line.category && line.category in eventsByCategory) {
        eventsByCategory[line.category] += 1;
      }
      eventsByName[line.event] = (eventsByName[line.event] ?? 0) + 1;
    }
  }

  let sessionsWithHeartbeat = 0;
  let sessionsWithDisabledSink = 0;
  let lastHeartbeatMs: number | null = null;
  const sessions: StatusReport["sessions"] = [];
  for (const [session_id, b] of perSession.entries()) {
    sessions.push({ session_id, started_at: b.started_at, events_total: b.events_total });
    if (b.had_heartbeat) sessionsWithHeartbeat += 1;
    if (b.sink_disabled) sessionsWithDisabledSink += 1;
    if (b.last_heartbeat_ms !== null) {
      lastHeartbeatMs =
        lastHeartbeatMs === null
          ? b.last_heartbeat_ms
          : Math.max(lastHeartbeatMs, b.last_heartbeat_ms);
    }
  }

  const nowMs = Date.now();
  const lastHeartbeatAgeSec =
    lastHeartbeatMs === null ? null : Math.max(0, Math.floor((nowMs - lastHeartbeatMs) / 1000));

  return {
    schema_version: 1,
    ts_generated: new Date(nowMs).toISOString(),
    window: { since: opts.since ?? null, until: new Date(nowMs).toISOString() },
    sessions,
    health: {
      sessions_total: perSession.size,
      sessions_with_heartbeat: sessionsWithHeartbeat,
      sessions_with_disabled_sink: sessionsWithDisabledSink,
      last_heartbeat_age_sec: lastHeartbeatAgeSec,
    },
    events_by_category: eventsByCategory,
    events_by_name: eventsByName,
  };
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Reset all module state. Intended for tests only. */
export function resetEventModule(): void {
  if (sinkState) {
    if (sinkState.heartbeatTimer) {
      clearInterval(sinkState.heartbeatTimer);
      sinkState.heartbeatTimer = null;
    }
    closeFd(sinkState);
  }
  sinkState = null;
}
