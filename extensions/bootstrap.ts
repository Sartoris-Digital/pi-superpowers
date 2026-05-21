/**
 * Bootstrap extension for pi-superpowers.
 *
 * Injects the using-superpowers skill content into every Pi session
 * via the context event, so the agent knows about available skills
 * and how to use them.
 *
 * Phase 6 wiring (PLAN steps 40b + 40d + 40f):
 *  - Compat check is performed INSIDE the before_agent_start callback so
 *    that registration always succeeds (safe no-op on failure) and the
 *    check runs lazily from the memoised ensureCompatible result.
 *  - Killswitch mode is read hot (on-disk) before each injection.
 *  - bootstrap.injected event emitted on successful injection.
 *  - Heartbeat started at registration time (unref'd).
 */

import * as crypto from "node:crypto";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { buildBootstrapContent } from "./bootstrap-utils.js";
import { ensureCompatible } from "./_compat.js";
import { emitEvent, startHeartbeat } from "./_events.js";
import { getKillSwitchMode } from "./_killswitch.js";

// ---------------------------------------------------------------------------
// Bootstrap content cache
// ---------------------------------------------------------------------------

let cachedContent: string | null = null;

function getContent(): string {
  if (!cachedContent) {
    cachedContent = buildBootstrapContent();
  }
  return cachedContent;
}

/** Reset the bootstrap content cache. Exported for tests only. */
export function resetBootstrapCache(): void {
  cachedContent = null;
}

// ---------------------------------------------------------------------------
// One-time peer-check-failed guard (emit at most once per session)
// ---------------------------------------------------------------------------

let peerCheckFailedEmitted = false;

// ---------------------------------------------------------------------------
// Extension registration
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  // Start the log-health heartbeat at registration. unref() is called inside
  // startHeartbeat so this timer never keeps the process alive on its own.
  startHeartbeat();

  // Inject superpowers content into the system prompt before each agent loop.
  // The compat check and killswitch check happen inside the callback so that
  // registration always succeeds — if either check fails we return {} (no-op).
  pi.on("before_agent_start", async () => {
    // TODO: emit bootstrap.skipped_resume once resume signal is available from
    // ExtensionAPI. Pi's ExtensionAPI does not currently expose a resumed-session
    // or has-prior-history flag, so we cannot detect a resume here.

    // Hot killswitch read (on-disk, always fresh).
    const ksMode = getKillSwitchMode();
    if (ksMode === "disabled") {
      // Operator has explicitly disabled all superpowers features.
      // Emit nothing — they already know.
      return {};
    }
    // "safe" mode keeps bootstrap injection (PLAN step 40f: bootstrap is
    // allowed in safe mode; persistence/orchestrator are suppressed elsewhere).
    // "off" is the normal case — fall through.

    // Compat check (memoized inside ensureCompatible — only scans disk once
    // per process even though before_agent_start may fire multiple times).
    const compat = await ensureCompatible("bootstrap");
    if (!compat.ok) {
      // Emit extension.peer_check_failed at most once per session to avoid
      // flooding the NDJSON sink on rapid repeated calls.
      if (!peerCheckFailedEmitted) {
        peerCheckFailedEmitted = true;
        // Emit one event per failing peer so the schema required fields are met.
        for (const err of compat.errors) {
          // Parse out the peer name from the error message (best-effort).
          const peerMatch = err.match(/"(@mariozechner\/[^"]+)"/);
          const peerName = peerMatch ? peerMatch[1] : "unknown";
          emitEvent("extension.peer_check_failed", {
            subject: "extension:bootstrap",
            extension_name: "bootstrap",
            peer_name: peerName,
            peer_version_installed: null,
            peer_version_required: "0.58.0",
          });
        }
      }
      return {};
    }

    // Build content (memoized) and compute SHA-256 for the injected event.
    const content = getContent();
    const sha256 = crypto.createHash("sha256").update(content).digest("hex");

    emitEvent("bootstrap.injected", {
      subject: "extension:bootstrap",
      bootstrap_content_sha256: sha256,
      injection_point: "before_agent_start",
      pi_version: process.version,
    });

    return {
      systemPrompt: `## Superpowers Skills Framework\n\n${content}`,
    };
  });
}
