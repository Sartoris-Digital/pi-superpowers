/**
 * Shared peer-version compatibility guard for pi-superpowers Phase 6.
 *
 * Every extension entrypoint (bootstrap, subagent, state-manager, persistence-engine,
 * orchestrator) MUST call `await ensureCompatible(extName)` as its first line. If the
 * check fails, the extension should register as a no-op rather than crashing mid-skill.
 *
 * Responsibilities:
 *  - Read installed peer versions via require.resolve + package.json (memoized).
 *  - Compare against MINIMUM_PEER_VERSIONS using a simple major.minor.patch semver.
 *  - Emit `extension.peer_check_failed` on mismatch / missing peer.
 *  - Provide `getChildPiBinary()` so subagent spawns use process.execPath, not $PATH.
 *  - Provide `checkChildVersionSkew()` for subagent's per-spawn version verification.
 *  - Honour PI_SUPERPOWERS_DISABLE / _SAFE_MODE emergency kill switches.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));

/**
 * Walks up from `startDir` looking for `node_modules/<pkg>/package.json`. We
 * avoid `require.resolve(pkg + '/package.json')` because some Pi peers do not
 * expose `./package.json` in their `exports` map (Node throws
 * ERR_PACKAGE_PATH_NOT_EXPORTED). The node_modules walk is the canonical
 * resolution algorithm and works regardless of an `exports` field.
 */
function findPeerPackageJson(pkg: string, startDir: string): string | null {
  let dir = startDir;
  while (true) {
    const candidate = path.join(dir, "node_modules", pkg, "package.json");
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// -- Peer version floor --------------------------------------------------------
//
// package.json declares peerDependencies as `*` (any). The conservative tested
// floor is 0.58.0 — all four peers ship in lockstep at 0.58.x at the time this
// guard was written. Bump these whenever pi-superpowers takes a hard dependency
// on a newer Pi API.
export const MINIMUM_PEER_VERSIONS: Readonly<Record<string, string>> = Object.freeze({
  "@mariozechner/pi-agent-core": "0.58.0",
  "@mariozechner/pi-coding-agent": "0.58.0",
  "@mariozechner/pi-ai": "0.58.0",
  "@mariozechner/pi-tui": "0.58.0",
});

// -- Event emission (lazy stub fallback) --------------------------------------
//
// extensions/_events.ts is being built in parallel by another agent. If it is
// not present at import time, we fall back to a stderr log so this module
// remains self-contained and testable in isolation.
type EmitFn = (event: string, fields: Record<string, unknown>) => void;

let cachedEmit: EmitFn | null = null;

async function getEmit(): Promise<EmitFn> {
  if (cachedEmit) return cachedEmit;
  try {
    // Dynamic specifier via variable so TypeScript does not statically
    // resolve the module while _events.ts is still being authored in
    // parallel. Once _events.ts lands, this picks up its real emitEvent.
    const specifier = "./_events.js";
    const mod = (await import(/* @vite-ignore */ specifier)) as {
      emitEvent?: EmitFn;
    };
    if (mod && typeof mod.emitEvent === "function") {
      cachedEmit = mod.emitEvent;
      return cachedEmit;
    }
  } catch {
    // _events.ts not built yet — fall through to stderr stub.
  }
  cachedEmit = (event: string, fields: Record<string, unknown>) => {
    try {
      process.stderr.write(
        `[pi-superpowers:_compat] ${event} ${JSON.stringify(fields)}\n`,
      );
    } catch {
      // best-effort
    }
  };
  return cachedEmit;
}

// -- Semver helpers (major.minor.patch only) ----------------------------------

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
}

function parseSemver(v: string): ParsedSemver | null {
  // Strip leading "v" and any pre-release / build metadata
  const trimmed = v.trim().replace(/^v/, "");
  const match = trimmed.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

/** Returns negative if a < b, zero if equal, positive if a > b. */
function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

// -- Peer scan (memoized) -----------------------------------------------------
//
// Test seam: `__setPeerScanner` lets the test suite swap the underlying
// resolver so we can stub missing or old peers without touching disk.

interface PeerScanResult {
  found: boolean;
  version: string | null;
}

type PeerScanner = (pkg: string) => PeerScanResult;

const defaultPeerScanner: PeerScanner = (pkg: string) => {
  const pkgJsonPath = findPeerPackageJson(pkg, HERE);
  if (!pkgJsonPath) return { found: false, version: null };
  try {
    const raw = fs.readFileSync(pkgJsonPath, "utf-8");
    const parsed = JSON.parse(raw) as { version?: string };
    return { found: true, version: parsed.version ?? null };
  } catch {
    return { found: false, version: null };
  }
};

let activeScanner: PeerScanner = defaultPeerScanner;

const peerCache = new Map<string, PeerScanResult>();

function scanPeer(pkg: string): PeerScanResult {
  const cached = peerCache.get(pkg);
  if (cached) return cached;
  const result = activeScanner(pkg);
  peerCache.set(pkg, result);
  return result;
}

/** Test-only: replace the underlying scanner and clear the cache. */
export function __setPeerScanner(scanner: PeerScanner | null): void {
  activeScanner = scanner ?? defaultPeerScanner;
  peerCache.clear();
}

/** Test-only: clear caches between tests. */
export function __resetCompatCache(): void {
  peerCache.clear();
  cachedChildBinary = null;
}

/** Test-only: returns how many times the underlying scanner was invoked
 * (cache misses) for a given peer since last reset. */
export function __getPeerCacheStats(): { size: number; peers: string[] } {
  return { size: peerCache.size, peers: [...peerCache.keys()] };
}

// -- ensureCompatible ---------------------------------------------------------

export interface CompatResult {
  ok: boolean;
  errors: string[];
}

function isEmergencyDisabled(): boolean {
  return (
    process.env.PI_SUPERPOWERS_DISABLE === "1" ||
    process.env.PI_SUPERPOWERS_SAFE_MODE === "1"
  );
}

export async function ensureCompatible(
  extensionName: string,
): Promise<CompatResult> {
  // Emergency-disable short-circuit: do NOT scan peers if an operator has
  // already chosen to disable the framework. Returning ok keeps the env
  // override semantics clean — the extension still no-ops elsewhere.
  if (isEmergencyDisabled()) {
    return { ok: true, errors: [] };
  }

  const errors: string[] = [];

  for (const [pkg, minimum] of Object.entries(MINIMUM_PEER_VERSIONS)) {
    const scan = scanPeer(pkg);

    if (!scan.found) {
      errors.push(
        `Peer "${pkg}" is not installed. Install >=${minimum} or downgrade pi-superpowers via npm install @sartoris/pi-superpowers@previous.`,
      );
      continue;
    }

    if (!scan.version) {
      errors.push(
        `Peer "${pkg}" is installed but its package.json has no version field. Reinstall to recover.`,
      );
      continue;
    }

    const installed = parseSemver(scan.version);
    const required = parseSemver(minimum);
    if (!installed) {
      errors.push(
        `Peer "${pkg}" has an unparseable version "${scan.version}". Minimum is ${minimum}.`,
      );
      continue;
    }
    if (!required) {
      // Should never happen — MINIMUM_PEER_VERSIONS is hand-curated.
      errors.push(
        `Internal: minimum version "${minimum}" for "${pkg}" is unparseable.`,
      );
      continue;
    }

    if (compareSemver(installed, required) < 0) {
      errors.push(
        `Peer "${pkg}" is at ${scan.version}, minimum is ${minimum}. Upgrade Pi or run npm install @sartoris/pi-superpowers@previous.`,
      );
    }
  }

  if (errors.length > 0) {
    const emit = await getEmit();
    emit("extension.peer_check_failed", {
      extension: extensionName,
      errors,
      minimums: { ...MINIMUM_PEER_VERSIONS },
    });
    return { ok: false, errors };
  }

  return { ok: true, errors: [] };
}

// -- Child Pi binary resolution ------------------------------------------------

let cachedChildBinary: string | null = null;

/**
 * Returns the absolute path to the Node binary the parent process is running
 * under. Subagent spawns should invoke this binary (not a $PATH `pi` lookup)
 * so a stale older `pi` first on $PATH cannot shadow the parent's install.
 */
export function getChildPiBinary(): string {
  if (cachedChildBinary) return cachedChildBinary;
  cachedChildBinary = process.execPath;
  return cachedChildBinary;
}

// -- Child version skew check --------------------------------------------------

export interface ChildVersionSkewResult {
  ok: boolean;
  parent_version: string;
  child_version: string | null;
  error: string | null;
}

/** The "parent" version is the bundled pi-coding-agent peer's version, since
 * that is what the subagent contract is pinned against. Falls back to
 * process.version if the peer is missing (which ensureCompatible() will have
 * already rejected separately). */
function getParentVersion(): string {
  const scan = scanPeer("@mariozechner/pi-coding-agent");
  if (scan.found && scan.version) return scan.version;
  return process.version;
}

/**
 * Spawns `<childPath> --version` with a 5s timeout, parses the resulting
 * version string, and compares it against the parent's bundled
 * pi-coding-agent peer version. A child that does not support --version
 * yet is tolerated (ok=true, child_version=null) so this guard never
 * blocks dispatch on a feature gap.
 */
export async function checkChildVersionSkew(
  childPath: string,
): Promise<ChildVersionSkewResult> {
  const parent_version = getParentVersion();

  let raw: string;
  try {
    const out = execFileSync(childPath, ["--version"], {
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf-8",
    });
    raw = out.toString();
  } catch (err) {
    // Some Pi binaries may not support --version yet; tolerate.
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: true,
      parent_version,
      child_version: null,
      error: `child --version failed: ${message}`,
    };
  }

  // Extract the first major.minor.patch found in stdout.
  const match = raw.match(/(\d+\.\d+\.\d+)/);
  if (!match) {
    return {
      ok: true,
      parent_version,
      child_version: null,
      error: `child --version output had no parseable semver: ${raw.trim().slice(0, 200)}`,
    };
  }

  const child_version = match[1];
  const childSv = parseSemver(child_version);
  const parentSv = parseSemver(parent_version);

  if (!childSv || !parentSv) {
    return {
      ok: true,
      parent_version,
      child_version,
      error: "unparseable parent or child semver",
    };
  }

  if (compareSemver(childSv, parentSv) !== 0) {
    return {
      ok: false,
      parent_version,
      child_version,
      error: `child version ${child_version} differs from parent ${parent_version}`,
    };
  }

  return {
    ok: true,
    parent_version,
    child_version,
    error: null,
  };
}

// Re-export the file path of this module's directory for tooling that wants
// to anchor relative resolves against the same install context.
export const COMPAT_MODULE_DIR = path.dirname(
  new URL(import.meta.url).pathname,
);
