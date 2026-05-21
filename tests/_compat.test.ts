import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  MINIMUM_PEER_VERSIONS,
  ensureCompatible,
  getChildPiBinary,
  checkChildVersionSkew,
  __setPeerScanner,
  __resetCompatCache,
  __getPeerCacheStats,
} from "../extensions/_compat.js";

const PEER_NAMES = Object.keys(MINIMUM_PEER_VERSIONS);

const ENV_KEYS = ["PI_SUPERPOWERS_DISABLE", "PI_SUPERPOWERS_SAFE_MODE"] as const;

function clearEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}

beforeEach(() => {
  clearEnv();
  __resetCompatCache();
  __setPeerScanner(null); // reset to default
});

afterEach(() => {
  clearEnv();
  __resetCompatCache();
  __setPeerScanner(null);
});

describe("MINIMUM_PEER_VERSIONS", () => {
  it("declares all four Pi peers", () => {
    expect(PEER_NAMES).toContain("@mariozechner/pi-agent-core");
    expect(PEER_NAMES).toContain("@mariozechner/pi-coding-agent");
    expect(PEER_NAMES).toContain("@mariozechner/pi-ai");
    expect(PEER_NAMES).toContain("@mariozechner/pi-tui");
  });

  it("is frozen", () => {
    expect(Object.isFrozen(MINIMUM_PEER_VERSIONS)).toBe(true);
  });
});

describe("ensureCompatible", () => {
  it("returns ok=true under currently installed peers (real check)", async () => {
    const result = await ensureCompatible("test-extension");
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it("returns ok=false naming the peer and minimum when peer is too old", async () => {
    __setPeerScanner((pkg) => {
      if (pkg === "@mariozechner/pi-ai") {
        return { found: true, version: "0.0.1" };
      }
      // Real-looking versions for the others
      return { found: true, version: "999.0.0" };
    });

    const result = await ensureCompatible("test-extension");
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.some((e) => e.includes("@mariozechner/pi-ai"))).toBe(true);
    expect(
      result.errors.some((e) =>
        e.includes(MINIMUM_PEER_VERSIONS["@mariozechner/pi-ai"]),
      ),
    ).toBe(true);
  });

  it("returns ok=false naming a missing peer", async () => {
    __setPeerScanner((pkg) => {
      if (pkg === "@mariozechner/pi-tui") {
        return { found: false, version: null };
      }
      return { found: true, version: "999.0.0" };
    });

    const result = await ensureCompatible("test-extension");
    expect(result.ok).toBe(false);
    expect(
      result.errors.some(
        (e) => e.includes("@mariozechner/pi-tui") && e.includes("not installed"),
      ),
    ).toBe(true);
  });

  it("PI_SUPERPOWERS_DISABLE=1 short-circuits even with missing peer", async () => {
    process.env.PI_SUPERPOWERS_DISABLE = "1";
    __setPeerScanner(() => ({ found: false, version: null }));

    const result = await ensureCompatible("test-extension");
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    // Crucial: scanner must NOT have been consulted at all.
    expect(__getPeerCacheStats().size).toBe(0);
  });

  it("PI_SUPERPOWERS_SAFE_MODE=1 short-circuits as well", async () => {
    process.env.PI_SUPERPOWERS_SAFE_MODE = "1";
    __setPeerScanner(() => ({ found: false, version: null }));

    const result = await ensureCompatible("test-extension");
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(__getPeerCacheStats().size).toBe(0);
  });

  it("memoizes: two calls produce only one scan per peer", async () => {
    let calls = 0;
    __setPeerScanner((pkg) => {
      calls++;
      return { found: true, version: "999.0.0" };
    });

    await ensureCompatible("a");
    await ensureCompatible("b");

    // 4 peers x 1 scan each = 4 total, NOT 8.
    expect(calls).toBe(PEER_NAMES.length);
    expect(__getPeerCacheStats().size).toBe(PEER_NAMES.length);
  });
});

describe("getChildPiBinary", () => {
  it("returns process.execPath (canary)", () => {
    expect(getChildPiBinary()).toBe(process.execPath);
  });

  it("is memoized (returns the same string instance across calls)", () => {
    const a = getChildPiBinary();
    const b = getChildPiBinary();
    expect(a).toBe(b);
  });
});

describe("checkChildVersionSkew", () => {
  it("returns ok=true when child prints the same version as the bundled peer (canary)", async () => {
    // Parent version comes from the installed pi-coding-agent peer. Stage a
    // fake child that prints that exact string — this is the spec's
    // "parent == child" canary: resolution + comparison path both succeed.
    const installed = readInstalledPeerVersion();
    const fake = makeFakeBinary(`pi version ${installed}`);
    try {
      const result = await checkChildVersionSkew(fake.path);
      expect(result.ok).toBe(true);
      expect(result.child_version).toBe(installed);
      expect(result.parent_version).toBe(installed);
    } finally {
      fake.cleanup();
    }
  });

  it("returns ok=false when child prints a different version", async () => {
    const fake = makeFakeBinary("pi version 0.0.1");
    try {
      const result = await checkChildVersionSkew(fake.path);
      expect(result.ok).toBe(false);
      expect(result.child_version).toBe("0.0.1");
      expect(result.error).toMatch(/differs from parent/);
    } finally {
      fake.cleanup();
    }
  });

  it("tolerates a child binary that does not support --version", async () => {
    const fake = makeFakeBinary("", { exitCode: 1 });
    try {
      const result = await checkChildVersionSkew(fake.path);
      // Per spec: tolerate failure, ok=true, child_version=null, error=<reason>.
      expect(result.ok).toBe(true);
      expect(result.child_version).toBe(null);
      expect(result.error).toBeTruthy();
    } finally {
      fake.cleanup();
    }
  });

  it("returns parent_version sourced from installed pi-coding-agent peer", async () => {
    const installed = readInstalledPeerVersion();
    const fake = makeFakeBinary(`pi version ${installed}`);
    try {
      const result = await checkChildVersionSkew(fake.path);
      expect(result.parent_version).toBe(installed);
    } finally {
      fake.cleanup();
    }
  });
});

// -- helpers ------------------------------------------------------------------

function readInstalledPeerVersion(): string {
  const pkgJson = path.join(
    process.cwd(),
    "node_modules",
    "@mariozechner",
    "pi-coding-agent",
    "package.json",
  );
  return JSON.parse(fs.readFileSync(pkgJson, "utf-8")).version as string;
}

interface FakeBinary {
  path: string;
  cleanup: () => void;
}

/** Creates a temporary executable shell script that prints the given line on
 * stdout and exits with `exitCode` (default 0). */
function makeFakeBinary(
  stdoutLine: string,
  opts: { exitCode?: number } = {},
): FakeBinary {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compat-fake-"));
  const file = path.join(dir, "fake-pi");
  const exitCode = opts.exitCode ?? 0;
  const script = `#!/usr/bin/env bash\necho "${stdoutLine.replace(/"/g, '\\"')}"\nexit ${exitCode}\n`;
  fs.writeFileSync(file, script, { mode: 0o755 });
  return {
    path: file,
    cleanup() {
      try {
        fs.unlinkSync(file);
        fs.rmdirSync(dir);
      } catch {
        // best-effort
      }
    },
  };
}
