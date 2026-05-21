# @sartoris/pi-superpowers Release Notes

## v3.0.0-rc.0 (unreleased)

**Status:** release candidate. Published under npm dist-tag `next`. Promotion to `latest` is gated on the seven-day canary criteria in `PLAN.md` step 42.

### Upstream sync: obra/superpowers v5.0.0 → v5.1.0

Brings every behavioral change from the upstream `obra/superpowers` v5.1.0 release into Pi, with Pi-native adaptations preserved. Pi-only skills (ralph, autopilot, ultrawork, troubleshooting, code-review, security-review, deep-interview, learner, deepsearch, deepinit, trace, ai-slop-cleaner, ecomode, external-context, cancel, plan, ralplan, simplify, ultraqa) are unchanged.

**Highlights:**

- **Inline self-review replaces subagent dispatch loops** in `brainstorming` and `writing-plans` (upstream v5.0.6). Saves ~25min per spec/plan cycle with comparable defect rates.
- **Worktree skills rewritten** (upstream v5.1.0 PR #1121): `GIT_DIR != GIT_COMMON_DIR` detection, user consent before creating, provenance-confined cleanup via `git worktree list --porcelain` only (no `rm -rf` fallback ever), detached-HEAD menu collapse.
- **Subagent-driven-development cadence fix** (upstream v5.1.0): "every 3 tasks" review cadence removed; replaced with "after each task or natural checkpoints" plus an explicit continuous-execution directive.
- **Integration sections removed** from every tracked skill (upstream v5.1.0).

### Pi-specific divergences (intentional)

These are documented in `.upstream-sync.json#diverged_decisions`:

- **Code-reviewer named agent kept.** Upstream v5.1.0 PR #1299 removed `agents/code-reviewer.md` and merged the persona into the skill file. Pi keeps the named agent as a first-class concept (Pi has 25 named agents). `scripts/sync-agent-from-skill.sh` regenerates the agent body from the canonical `skills/requesting-code-review/code-reviewer.md` persona; CI hash check prevents drift.
- **Legacy slash commands kept.** `/brainstorm`, `/execute-plan`, `/write-plan` remain as Pi prompts — Pi has no `Skill` tool name-resolution, so the prompts are the user-facing entry points.
- **Harness-specific manifests not ported.** `.cursor-plugin/`, `.codex-plugin/`, `.opencode/`, `gemini-extension.json`, `hooks/session-start`, `hooks/run-hook.cmd`, and related files are intentionally not bundled in Pi (Pi has one harness — Pi).
- **Brainstorm server not ported.** The visual companion (local HTTP server for browser mockups) and its supporting `skills/brainstorming/scripts/*` are intentionally not bundled in Pi. Brainstorming on Pi is text-only.
- **Copilot/Codex/Gemini tool maps not ported.** Pi ships only `skills/using-superpowers/references/pi-tools.md`. Other harness tool maps live upstream.

### New CI gates (run as part of `npm test`)

- **`scripts/check-anthropic-refs.sh`** — brand-string check against `.allow-brand.json`. Inline `<!-- allow-brand: ... -->` directives in imported content are treated as poisoning attempts.
- **`scripts/check-claude-primitives.ts`** — Claude Code primitive token check (Read/Bash/Edit/Task/AskUserQuestion/…) against `.allow-primitives.json`. Scans YAML frontmatter `tools:` fields, JSON examples, code-formatted markdown tokens, and TypeScript string literals.
- **`scripts/check-executable-assets.ts`** — upstream executable-asset trust gate (per-file SHA-256 review required before any helper can copy or execute upstream-imported binaries/scripts).
- **`scripts/check-upstream-drift.sh`** — periodic upstream-divergence audit (planned for Phase 7).

### Provider neutrality

Pi superpowers is **provider-neutral** by design.

- **Direct dependencies** on `@anthropic-ai/*` or `claude-*` packages: NONE.
- **Runtime imports** of Anthropic-specific code paths: NONE.
- **Bundled defaults**: tier aliases (`fast` / `standard` / `reasoning`) in agent frontmatter and `extensions/model-router-utils.ts`. Claude SKUs (`claude-haiku-4-5`, `claude-sonnet-4-6`, `claude-opus-4-6`) are shown as one valid provider choice in tier examples — users override per their Pi provider configuration in `.pi/superpowers.json`. **No Claude credentials are required** for a Pi session with subagent / parallel / chain dispatch to work end-to-end (verified in the canary acceptance gate).
- **Transitive dependencies** via `@mariozechner/pi-ai` may pull in `@anthropic-ai/sdk`. This is Pi's provider layer and is unaffected by this package.

### Rollout infrastructure (Phase 6)

- **Shared peer-version guard** (`extensions/_compat.ts`): every extension calls `ensureCompatible()` as its first line. Mismatch → extension registers as a no-op and emits `extension.peer_check_failed`. Emergency env-var short-circuit (`PI_SUPERPOWERS_DISABLE`, `PI_SUPERPOWERS_SAFE_MODE`).
- **Child-PATH skew detection**: `subagent` resolves the child Pi binary from `process.execPath` (not `$PATH`). Version mismatch → emit `subagent.version_skew_detected` and abort.
- **Schema-bounded NDJSON event log** (`extensions/_events.ts`): per-session file at `~/.pi/logs/superpowers/<session_id>.ndjson`. Best-effort nonblocking writes. Bounded retention (14 days, 100 MiB total, 10 MiB per file). Central redaction (paths under `$HOME` → `~`, absolute paths → basename, drop unknown fields). `log.heartbeat` every 5 min. `superpowers status --json` aggregates across sessions.
- **Hot on-disk killswitch** (`extensions/_killswitch.ts`): `~/.pi/state/superpowers-killswitch.json` polled before every persistence iteration and every subagent dispatch. Modes: `off` / `safe` / `disabled`. Child PIDs tracked at dispatch time in `~/.pi/state/superpowers-children-<session_id>.json`; on disable or timeout, parent SIGTERMs then SIGKILLs the child tree.
- **Per-session + host-wide budgets** in `subagent` and `persistence-engine`. Host budget lives in `~/.pi/state/superpowers-host-budget.json` with TTL'd reservations (crashed sessions can't leak capacity).

### CLI deliverables

- `pi-superpowers doctor [--fix] [--restore <ts>|latest] [--scope project|user|both]` — config audit + reversible migration. Backups go to `.pi/.superpowers-backup/<ts>/` (project scope) or `~/.pi/.superpowers-backup/<ts>/` (user scope) with `manifest.json` (SHA-256 + `legacy/` v2-shaped equivalents).
- `pi-superpowers status [--json] [--since <iso>] [--session <id>] [--export <path>]` — aggregated event-log status with health heartbeat.
- `pi-superpowers killswitch {set safe|disabled --reason <text> | clear | status}` — hot killswitch CLI.
- `pi-superpowers rollback-skill <name>` — extracts a v2 skill snapshot from bundled `dist/v2-skill-snapshots.tar.gz` into the installed `node_modules/...` and pins it in `.pi/superpowers.json#skill_pins`.

### Migration notes for v2.2.x → v3.0.0-rc.0 users

1. **Install:** `npm i @sartoris/pi-superpowers@next`
2. **Audit your config:** `npx pi-superpowers doctor` — flags legacy `model:` SKUs in `.pi/superpowers.json` / agent frontmatter overrides and offers `--fix` rewrites to tier aliases.
3. **Apply migrations:** `npx pi-superpowers doctor --fix` — writes are reversible via `pi-superpowers doctor --restore latest`.
4. **Verify your install:** `npx pi-superpowers status --json` should show one heartbeat after a session starts.
5. **Downgrade if needed:** `npm i @sartoris/pi-superpowers@previous` — `@previous` is pinned at the last v2.2.x release.

### Acceptance gate (must pass before promotion to `@latest`)

Per `PLAN.md` step 42, aggregated from `scripts/canary-collect.ts` evidence:

- `npm test` green
- `scripts/check-anthropic-refs.sh` exits 0
- `scripts/check-claude-primitives.ts` exits 0
- `scripts/check-upstream-drift.sh` reports zero unexpected drift in tracked skills
- Packed-package smoke test (`npm pack` + `npx --package <tarball> pi-superpowers doctor --json`) returns valid JSON
- Bootstrap injects `using-superpowers` exactly once per session; auto-triggers `brainstorming` on the React-todo acceptance test
- One `subagent` dispatch (single + parallel + chain) succeeds end-to-end **with no Anthropic credentials configured**
- `pi-superpowers doctor` reports zero P0/P1 on every canary install; valid backup manifest exists where `--fix` ran
- Aggregated event-log evidence: zero `regression`-category events across the 7-day canary; `migration`-category events counted separately (not blocking — confirms doctor is finding real legacy state)
- Downgrade dry-run from `@next` to `@previous` (after a v3 `doctor --fix` ran) produces a clean v2.2.x session
- Two-parent-session host-budget contention test passes
- Every kill switch verified to halve the documented surface area

## v2.2.0 (2026-04-04)

Internal milestone (no release notes file existed yet). Highlights:

- Ported obra/superpowers v5.0.0 skills (initial port)
- Ported OMC v4.8.2 agents and skills
- Added simplify skill
- Added troubleshooting multi-agent pipeline

## v2.1.0 and earlier

See git log; release notes start at v3.0.0-rc.0.
