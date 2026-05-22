import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import * as crypto from "node:crypto";
import * as path from "node:path";
import { readState, writeState, isStale } from "./state-manager-utils.js";
import { loadRouterConfig } from "./model-router-utils.js";
import { ensureCompatible } from "./_compat.js";
import { emitEvent } from "./_events.js";
import { getKillSwitchMode } from "./_killswitch.js";

const PERSISTENCE_MODES = ["ralph", "autopilot"];
const CANCEL_SIGNAL_KEY = "cancel-signal";
const DEFAULT_MAX_PERSISTENCE_ITERATIONS = 50;

export default async function (pi: ExtensionAPI) {
  // Step 40b: peer compatibility check — register as no-op if check fails or
  // emergency disable env var is set.
  const compat = await ensureCompatible("persistence-engine");
  if (!compat.ok) {
    // No-op registration: handlers are not attached.
    return;
  }

  // Step 40f (load-time): PI_SUPERPOWERS_DISABLE=1 → no-op.
  if (process.env.PI_SUPERPOWERS_DISABLE === "1") {
    return;
  }

  let stateDir = ".pi/state";
  let maxIterations = DEFAULT_MAX_PERSISTENCE_ITERATIONS;
  let staleTimeout = 14400;

  // session_start now fires on startup, reload, new, resume, and fork (Pi 0.65+).
  // Rebind stateDir and config on every session switch so paths stay correct.
  pi.on("session_start", async (event, ctx) => {
    stateDir = path.join(ctx.cwd, ".pi", "state");
    const config = loadRouterConfig(ctx.cwd);
    // Prefer limits.perSession.maxPersistenceIterations (PLAN 40e); fall back
    // to the legacy persistence.maxIterations key already in RouterConfig.
    const limitsBlock = (config as unknown as Record<string, unknown>).limits as
      | Record<string, Record<string, number>>
      | undefined;
    maxIterations =
      limitsBlock?.perSession?.maxPersistenceIterations ??
      config.persistence.maxIterations ??
      DEFAULT_MAX_PERSISTENCE_ITERATIONS;
    staleTimeout = config.persistence.staleTimeout;

    // On resume, log active modes so the LLM sees them in context.
    // No explicit restore action needed — the agent_end handler will
    // pick up active states and inject continuation messages automatically.
    // State persistence is handled by writeState's atomic writes.
  });

  pi.on("agent_end", async (_event, _ctx) => {
    // Step 40f: PI_SUPERPOWERS_SAFE_MODE at loop entry — safe mode shuts down
    // persistence entirely per PLAN 40f.
    if (process.env.PI_SUPERPOWERS_SAFE_MODE === "1") {
      return;
    }

    // Step 40f (hot): check on-disk killswitch before starting a new run.
    const ksAtEntry = getKillSwitchMode();
    if (ksAtEntry === "safe") {
      // Safe mode disables persistence. Emit cap_hit with cap=0 to signal
      // that the loop did not start due to the killswitch.
      const loopId = crypto.randomUUID();
      emitEvent("persistence.cap_hit", {
        subject: "loop:persistence",
        loop_id: loopId,
        iterations_run: 0,
        cap: 0,
        // reason field is not in the schema and will be silently dropped by
        // the schema-bounded emitter, but is provided for completeness.
        reason: "killswitch_safe",
      });
      return;
    }
    if (ksAtEntry === "disabled") {
      return;
    }

    // Check for cancel signal first
    const cancelSignal = readState(stateDir, CANCEL_SIGNAL_KEY);
    if (cancelSignal) return; // Let the agent stop

    // Generate a loop ID for this persistence run so all iterations can be
    // correlated (PLAN 40e loop-ID generation).
    const loopId = crypto.randomUUID();
    let iterationsRun = 0;

    // Check each persistence mode
    for (const mode of PERSISTENCE_MODES) {
      const state = readState(stateDir, mode);
      if (!state?.active) continue;

      // Step 40f (hot): re-read killswitch at the start of every iteration.
      const ks = getKillSwitchMode();
      if (ks === "disabled") {
        // Complete the current iteration's cleanup (state already consistent
        // because we haven't mutated anything yet), then abort cleanly.
        emitEvent("persistence.cap_hit", {
          subject: "loop:persistence",
          loop_id: loopId,
          iterations_run: iterationsRun,
          cap: maxIterations,
          reason: "killswitch_disabled",
        });
        return;
      }
      if (ks === "safe") {
        // Safe mode: shut down persistence immediately.
        emitEvent("persistence.cap_hit", {
          subject: "loop:persistence",
          loop_id: loopId,
          iterations_run: iterationsRun,
          cap: 0,
          reason: "killswitch_safe",
        });
        return;
      }

      // Guard: max iterations (Step 40e cap enforcement)
      const iteration = (state._persistenceIteration as number) || 0;
      if (iteration >= maxIterations) {
        writeState(stateDir, mode, { ...state, active: false, reason: "max iterations reached" });
        emitEvent("persistence.cap_hit", {
          subject: "loop:persistence",
          loop_id: loopId,
          iterations_run: iterationsRun,
          cap: maxIterations,
        });
        return;
      }

      // Guard: staleness
      if (isStale(state, staleTimeout)) {
        writeState(stateDir, mode, { ...state, active: false, reason: "stale timeout" });
        return;
      }

      // Increment iteration counter
      const nextIteration = iteration + 1;
      iterationsRun += 1;
      writeState(stateDir, mode, { ...state, _persistenceIteration: nextIteration });

      // Step 40d: emit persistence.iteration for this loop step.
      emitEvent("persistence.iteration", {
        subject: "loop:persistence",
        loop_id: loopId,
        iteration: nextIteration,
        max_iterations: maxIterations,
      });

      // Inject continuation message
      try {
        pi.sendMessage(
          {
            customType: "persistence-engine",
            content: `[Persistence: ${mode} mode active, iteration ${nextIteration}/${maxIterations}. Continue working on remaining tasks. Use \`state read ${mode}\` to check progress. When all work is done, update state to active: false, then invoke /cancel.]`,
            display: true,
          },
          { deliverAs: "followUp", triggerTurn: true },
        );
      } catch {
        // Session shutting down — save state for resume
      }
      return; // Only handle one active mode
    }
  });

  // No session_shutdown handler needed: state is persisted atomically
  // via writeState() on every update, so no flush is required.
}
