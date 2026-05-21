/**
 * Hot on-disk killswitch reader and child-PID tracker for pi-superpowers.
 *
 * Killswitch file: ~/.pi/state/superpowers-killswitch.json
 *   { mode: "off"|"safe"|"disabled", set_at: string, reason: string, set_by: string }
 *   Missing file → mode "off" (fail-safe).
 *   Malformed file → log stderr warning, return mode "off".
 *
 * Children file: ~/.pi/state/superpowers-children-<session_id>.json
 *   { tracked: [{ pid, agent, started_at }], session_id }
 *
 * Atomicity strategy:
 *   All writes use tmp-file + fsync + rename (POSIX atomic on same filesystem).
 *
 *   Cross-process locking: the children file uses a lightweight O_EXCL lockfile
 *   (~/.pi/state/superpowers-children-<session_id>.json.lock). Within a single
 *   process all mutations are serialised via a JS promise queue so the lock is
 *   only needed to guard against concurrent *processes* modifying the same file.
 *
 *   NOTE (v1 limitation): O_EXCL provides mutual exclusion between processes on
 *   the same host, but does NOT work reliably on NFS/SMB-mounted home directories.
 *   For NFS homes, disable cross-process PID tracking or ensure only one Pi
 *   process runs per session ID.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";

// ---------------------------------------------------------------------------
// Test reset hook
// ---------------------------------------------------------------------------

/**
 * Reset all module-level memoised state.
 * Exported for use in tests only — not part of the public production API.
 */
export function __resetForTest(): void {
  _sessionId = undefined;
  _mutationQueue = Promise.resolve();
}

// ---------------------------------------------------------------------------
// Session ID
// ---------------------------------------------------------------------------

let _sessionId: string | undefined;

function getSessionId(): string {
  if (_sessionId !== undefined) return _sessionId;
  _sessionId =
    process.env["CLAUDE_SESSION_ID"] ??
    process.env["CLAUDECODE_SESSION_ID"] ??
    process.env["PI_SESSION_ID"] ??
    crypto.randomUUID();
  return _sessionId;
}

// ---------------------------------------------------------------------------
// State directory
// ---------------------------------------------------------------------------

function stateDir(): string {
  return path.join(os.homedir(), ".pi", "state");
}

function killswitchPath(): string {
  return path.join(stateDir(), "superpowers-killswitch.json");
}

function childrenPath(sessionId: string): string {
  return path.join(stateDir(), `superpowers-children-${sessionId}.json`);
}

function childrenLockPath(sessionId: string): string {
  return `${childrenPath(sessionId)}.lock`;
}

// ---------------------------------------------------------------------------
// Killswitch shape
// ---------------------------------------------------------------------------

export type KillSwitchMode = "off" | "safe" | "disabled";

export interface KillSwitchState {
  mode: KillSwitchMode;
  set_at: string;
  reason: string;
  set_by: string;
}

function isKillSwitchState(v: unknown): v is KillSwitchState {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    (o["mode"] === "off" || o["mode"] === "safe" || o["mode"] === "disabled") &&
    typeof o["set_at"] === "string" &&
    typeof o["reason"] === "string" &&
    typeof o["set_by"] === "string"
  );
}

// ---------------------------------------------------------------------------
// Atomic write helper
// ---------------------------------------------------------------------------

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmp = `${filePath}.tmp`;
  const content = JSON.stringify(data, null, 2);
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

// ---------------------------------------------------------------------------
// Killswitch reads (always fresh — no cache)
// ---------------------------------------------------------------------------

/**
 * Read killswitch mode fresh from disk. Never cached.
 * Missing file → "off". Malformed → "off" + stderr warning.
 */
export function getKillSwitchMode(): KillSwitchMode {
  const fp = killswitchPath();
  if (!fs.existsSync(fp)) return "off";

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(fp, "utf-8"));
  } catch {
    process.stderr.write(
      `[pi-superpowers] WARNING: killswitch file malformed (parse error): ${fp}\n`,
    );
    return "off";
  }

  if (!isKillSwitchState(raw)) {
    process.stderr.write(
      `[pi-superpowers] WARNING: killswitch file malformed (schema mismatch): ${fp}\n`,
    );
    return "off";
  }

  return raw.mode;
}

/**
 * Returns true when killswitch mode is anything other than "off".
 */
export function isKillSwitchActive(): boolean {
  return getKillSwitchMode() !== "off";
}

/**
 * Returns full killswitch state or null if file is missing / malformed.
 */
export function getKillSwitchDetails(): KillSwitchState | null {
  const fp = killswitchPath();
  if (!fs.existsSync(fp)) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(fp, "utf-8"));
  } catch {
    return null;
  }

  if (!isKillSwitchState(raw)) return null;
  return raw;
}

// ---------------------------------------------------------------------------
// Killswitch writes (used by CLI)
// ---------------------------------------------------------------------------

/**
 * Atomically set the killswitch file to the given mode.
 */
export function setKillSwitch(mode: KillSwitchMode, reason: string, setBy: string): void {
  const state: KillSwitchState = {
    mode,
    set_at: new Date().toISOString(),
    reason,
    set_by: setBy,
  };
  atomicWriteJson(killswitchPath(), state);
}

/**
 * Clear the killswitch by atomically writing mode "off".
 */
export function clearKillSwitch(): void {
  setKillSwitch("off", "", "");
}

// ---------------------------------------------------------------------------
// Child PID tracking shape
// ---------------------------------------------------------------------------

export interface TrackedChild {
  pid: number;
  agent: string;
  started_at: string;
}

interface ChildrenFile {
  session_id: string;
  tracked: TrackedChild[];
}

function isChildrenFile(v: unknown): v is ChildrenFile {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return typeof o["session_id"] === "string" && Array.isArray(o["tracked"]);
}

// ---------------------------------------------------------------------------
// In-process serialisation queue for children file mutations
// ---------------------------------------------------------------------------

let _mutationQueue: Promise<void> = Promise.resolve();

function enqueueMutation(fn: () => void): void {
  _mutationQueue = _mutationQueue.then(() => {
    fn();
  });
}

// ---------------------------------------------------------------------------
// O_EXCL lockfile helpers (cross-process guard)
// ---------------------------------------------------------------------------

const LOCK_RETRY_MS = 20;
const LOCK_TIMEOUT_MS = 2000;
const LOCK_STALE_MS = 10_000; // treat lock as stale after 10 s

function acquireLock(lockPath: string): boolean {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      // O_EXCL | O_CREAT is atomic — only one process succeeds
      const fd = fs.openSync(lockPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // Check staleness
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // lock was removed between check and stat — retry
      }
      // Busy-wait in tiny increments (synchronous — acceptable for short critical section)
      const start = Date.now();
      while (Date.now() - start < LOCK_RETRY_MS) { /* spin */ }
    }
  }
  return false;
}

function releaseLock(lockPath: string): void {
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // already gone — ignore
  }
}

// ---------------------------------------------------------------------------
// Children file: read / write helpers
// ---------------------------------------------------------------------------

function readChildrenFile(sessionId: string): ChildrenFile {
  const fp = childrenPath(sessionId);
  if (!fs.existsSync(fp)) {
    return { session_id: sessionId, tracked: [] };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(fp, "utf-8")) as unknown;
    if (isChildrenFile(raw)) return raw;
  } catch {
    // fall through
  }
  return { session_id: sessionId, tracked: [] };
}

function writeChildrenFile(sessionId: string, data: ChildrenFile): void {
  atomicWriteJson(childrenPath(sessionId), data);
}

function withChildrenLock(sessionId: string, fn: () => void): void {
  // Ensure the state directory exists before attempting the O_EXCL lock create
  const dir = stateDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const lp = childrenLockPath(sessionId);
  const acquired = acquireLock(lp);
  if (!acquired) {
    process.stderr.write(
      `[pi-superpowers] WARNING: could not acquire children lock for session ${sessionId} — skipping mutation\n`,
    );
    return;
  }
  try {
    fn();
  } finally {
    releaseLock(lp);
  }
}

// ---------------------------------------------------------------------------
// Child PID tracking public API
// ---------------------------------------------------------------------------

/**
 * Record a child PID as being tracked for the current session.
 * Safe to call from concurrent dispatches in the same process (serialised via
 * the in-process mutation queue + O_EXCL lockfile for cross-process safety).
 */
export function trackChildPid(pid: number, agent: string): void {
  const sessionId = getSessionId();
  enqueueMutation(() => {
    withChildrenLock(sessionId, () => {
      const data = readChildrenFile(sessionId);
      // Deduplicate: don't add the same PID twice
      if (!data.tracked.some((c) => c.pid === pid)) {
        data.tracked.push({ pid, agent, started_at: new Date().toISOString() });
        writeChildrenFile(sessionId, data);
      }
    });
  });
}

/**
 * Remove a PID from the tracked list (called on graceful child completion).
 */
export function untrackChildPid(pid: number): void {
  const sessionId = getSessionId();
  enqueueMutation(() => {
    withChildrenLock(sessionId, () => {
      const data = readChildrenFile(sessionId);
      const before = data.tracked.length;
      data.tracked = data.tracked.filter((c) => c.pid !== pid);
      if (data.tracked.length !== before) {
        writeChildrenFile(sessionId, data);
      }
    });
  });
}

/**
 * Fresh read of tracked children for the current session.
 */
export function getTrackedChildren(): TrackedChild[] {
  const sessionId = getSessionId();
  return readChildrenFile(sessionId).tracked;
}

/**
 * Remove the children tracking file for the current session.
 */
export function clearTrackedChildren(): void {
  const sessionId = getSessionId();
  const fp = childrenPath(sessionId);
  try {
    fs.unlinkSync(fp);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

// ---------------------------------------------------------------------------
// Tree termination
// ---------------------------------------------------------------------------

export interface TerminateResult {
  terminated: number;
  killed: number;
  alreadyDead: number;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    // EPERM means the process exists but we can't signal it
    if (code === "EPERM") return true;
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Send SIGTERM to all tracked child PIDs, wait signalDelayMs, then SIGKILL
 * any still alive. Always clears the tracked-children file at the end.
 *
 * Returns counts: { terminated, killed, alreadyDead }
 *   terminated — PID exited after SIGTERM (before SIGKILL window)
 *   killed     — PID required SIGKILL
 *   alreadyDead — PID was not alive when we checked
 */
export async function terminateTrackedChildren(
  opts: { signalDelayMs?: number } = {},
): Promise<TerminateResult> {
  const delayMs = opts.signalDelayMs ?? 5000;
  const children = getTrackedChildren();

  let terminated = 0;
  let killed = 0;
  let alreadyDead = 0;

  // First pass: SIGTERM (or record already-dead)
  const toKill: number[] = [];
  for (const child of children) {
    const { pid } = child;

    if (!isAlive(pid)) {
      alreadyDead++;
      continue;
    }

    try {
      process.kill(pid, "SIGTERM");
      toKill.push(pid);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") {
        alreadyDead++;
      } else if (code === "EPERM") {
        process.stderr.write(
          `[pi-superpowers] WARNING: EPERM sending SIGTERM to PID ${pid} (different user) — skipping\n`,
        );
      } else {
        process.stderr.write(
          `[pi-superpowers] WARNING: error sending SIGTERM to PID ${pid}: ${String(err)}\n`,
        );
      }
    }
  }

  if (toKill.length > 0) {
    await sleep(delayMs);
  }

  // Second pass: check survivors, SIGKILL if needed
  for (const pid of toKill) {
    if (!isAlive(pid)) {
      terminated++;
      continue;
    }

    try {
      process.kill(pid, "SIGKILL");
      killed++;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ESRCH") {
        // Died between check and kill — counts as terminated
        terminated++;
      } else if (code === "EPERM") {
        process.stderr.write(
          `[pi-superpowers] WARNING: EPERM sending SIGKILL to PID ${pid} (different user) — skipping\n`,
        );
      } else {
        process.stderr.write(
          `[pi-superpowers] WARNING: error sending SIGKILL to PID ${pid}: ${String(err)}\n`,
        );
      }
    }
  }

  // Always clean up, regardless of kill success
  clearTrackedChildren();

  return { terminated, killed, alreadyDead };
}
