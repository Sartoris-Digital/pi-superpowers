# Pi Superpowers Operator Runbook

How to deploy, monitor, and recover the `@sartoris/pi-superpowers` extension package in production.

> **Status:** scaffold. Per `PLAN.md` Phase 6, this runbook is populated as the rollout infrastructure (40a–40g) lands. Sections marked _(planned)_ describe behavior not yet shipped.

## Quick reference

| Situation | Command |
|---|---|
| Something is wrong, want to stop in-flight work | `superpowers killswitch set safe --reason <text>` _(planned)_ |
| Stop EVERYTHING right now | `superpowers killswitch set disabled --reason <text>` _(planned)_ |
| Resume after killswitch | `superpowers killswitch clear` _(planned)_ |
| Downgrade to v2.2.x | `npm i @sartoris/pi-superpowers@previous` |
| Roll back a single skill on v3 | `pi-superpowers rollback-skill <name>` _(planned)_ |
| Restore configs from doctor backup | `superpowers doctor --restore latest` _(planned)_ |
| Check health | `superpowers status --json` _(planned)_ |
| Audit configs / find legacy state | `superpowers doctor` _(planned)_ |
| Capture incident snapshot | `superpowers status --json --export <path>` _(planned)_ |

## Killswitch (40f)

Three kill-switch tiers, env vars + on-disk flag:

**Load-time env vars (require process restart):**

- `PI_SUPERPOWERS_DISABLE=1` — every extension registers as no-op. No bootstrap, no subagent, no persistence.
- `PI_SUPERPOWERS_SAFE_MODE=1` — bootstrap + `subagent` only. `persistence-engine` and `orchestrator` disabled. Protected-agent overrides forced to `strict` (no allowlist consultation).
- `PI_SUPERPOWERS_DEBUG=1` — verbose event-log to stderr.
- Per-extension granular flags: `PI_SUPERPOWERS_DISABLE_PERSISTENCE=1`, etc.

**Hot on-disk flag (no restart required, polled per-iteration):**

File: `~/.pi/state/superpowers-killswitch.json` _(planned)_

```json
{
  "mode": "off|safe|disabled",
  "set_at": "<iso8601>",
  "reason": "<string>",
  "set_by": "<operator>"
}
```

When `mode != "off"`, the persistence loop aborts after the current iteration's cleanup and any new subagent dispatch fails closed with `subagent.killswitch_active`. Child subagent PIDs (tracked at dispatch time in `~/.pi/state/superpowers-children-<session_id>.json`) are SIGTERMed then SIGKILLed after 5s.

## Downgrade (40a, 40g)

### One-line downgrade to v2

```bash
npm i @sartoris/pi-superpowers@previous
```

Verify: `npm view @sartoris/pi-superpowers@previous version` should print `2.2.0`.

### After v3's `doctor --fix` ran (configs mutated)

If `superpowers doctor --fix` ran on this install and rewrote `.pi/superpowers.json` to use tier aliases, restore the v2-shaped config first:

```bash
superpowers doctor --restore latest --scope both
```

Then downgrade:

```bash
npm i @sartoris/pi-superpowers@previous
```

Manual escape hatch (if doctor restore fails): the `legacy/` subdirectory in each scope's backup contains v2-shaped equivalents of every rewritten file. For example:

```bash
mv ~/.pi/.superpowers-backup/<ts>/legacy/superpowers.json ~/.pi/superpowers.json
```

### Per-skill rollback (stay on v3, revert one skill to v2 shape)

For users who installed via npm (no git history available):

```bash
pi-superpowers rollback-skill <skill-name>
```

Extracts the named skill from the bundled `dist/v2-skill-snapshots.tar.gz` into `node_modules/@sartoris/pi-superpowers/skills/<name>/` and pins it in `.pi/superpowers.json#skill_pins`.

For users with the source checkout:

```bash
git show v2.2.0:skills/<name>/SKILL.md > skills/<name>/SKILL.md
```

## Health monitoring (40d)

### Tail the event log

```bash
tail -F ~/.pi/logs/superpowers/<session_id>.ndjson
```

Per-session NDJSON files. Bounded retention (default 14 days, 100 MiB total, 10 MiB per file).

### Aggregate status

```bash
superpowers status --json
```

Returns an aggregate of events across sessions plus a `health` object:

```json
{
  "health": {
    "sessions_total": 5,
    "sessions_with_heartbeat": 5,
    "sessions_with_disabled_sink": 0,
    "last_heartbeat_age_sec": 47
  },
  "events_by_category": {
    "info": 1284,
    "migration": 12,
    "regression": 0,
    "security": 0
  },
  "events_by_name": { ... }
}
```

### Alert thresholds

Page on-call (or open a P1) when any of these breach for a sustained window:

| Signal | Threshold | Severity |
|---|---|---|
| `schema.validation_failed` | > 5 / session-hour | P1 |
| `subagent.dispatched` | > 50 / session-10min | P2 (cost) |
| `bootstrap.peer_check_failed` | any | P0 |
| `extension.peer_check_failed` | any | P0 |
| `subagent.budget_exceeded scope=host` | repeating within 1h | P1 |
| `health.sessions_with_disabled_sink` | > 0 | P1 (silent log failure) |
| `health.last_heartbeat_age_sec` | > 600 in active session | P1 |

`schema.legacy_config_found` and other `migration`-category events are EXPECTED during the v2→v3 canary and do not page.

## Incident snapshot

When something goes wrong, capture this BEFORE making changes:

```bash
superpowers status --json --export ~/incident-$(date +%s).tar.gz
superpowers doctor --json > ~/incident-doctor-$(date +%s).json
cat .upstream-sync.json > ~/incident-sync-$(date +%s).json
git rev-parse HEAD > ~/incident-head-$(date +%s).txt   # if in a checkout
```

The exported tarball contains: aggregated event log (last 7 days), redacted, the killswitch state, the host-budget snapshot, peer-version table.

## Troubleshooting

### Bootstrap not injecting / `brainstorming` not auto-triggering

1. `superpowers doctor` — check for `bootstrap.peer_check_failed` warnings.
2. Verify `.pi/superpowers.json` has no `bootstrap.disabled: true`.
3. Verify `PI_SUPERPOWERS_DISABLE` is not set in the environment.
4. Check `~/.pi/logs/superpowers/<session_id>.ndjson` for `bootstrap.skipped_resume` or `bootstrap.peer_check_failed`.

### Subagent dispatch fails with `subagent.budget_exceeded`

1. Check scope: `perSession` (in-process limit) vs `host` (cross-session limit).
2. `superpowers status --json` shows current host-budget consumption.
3. Adjust `.pi/superpowers.json#limits.host.*` if the cap is too low for legitimate workloads; consider increasing rather than disabling.

### `override.rejected_schema` for a legitimate agent override

1. Run `superpowers doctor` to see what schema fields the override violates.
2. Common cause: literal Claude model ID in `model:` frontmatter — change to a tier alias (`fast`/`standard`/`reasoning`).
3. If the override is intentional and trusted, add its content-hash to `.pi/protected-agent-allowlist.json` with reviewer + reason.

### `subagent.version_skew_detected`

Parent process and child subagent are using different Pi installations. Investigate `$PATH`, `which pi`, and `process.execPath`. The parent dispatches to the binary in its own install context, not via `$PATH`; if the canary test is firing this, there is a real skew.

## Release-owner duties (during canary)

When acting as the release owner for a v3.x.y-rc.* canary:

1. **Daily evidence collection:** ask each canary install to run `superpowers status --json --export` and send you the tarball. Aggregate into `docs/canary/<rc-version>/evidence.json` via `scripts/canary-collect.ts` _(planned)_.
2. **Promotion gate:** the gate is in `PLAN.md` step 42. Block promotion if any canary install has:
   - `health.sessions_with_disabled_sink > 0` (silent log failure)
   - any `regression`-category events
   - `health.last_heartbeat_age_sec` exceeding the session's active window
3. **Promote:** `npm dist-tag add @sartoris/pi-superpowers@<rc-version> latest` only after the gate passes.
4. **Pin previous:** confirm `@previous` still points at `2.2.x` (`npm view @sartoris/pi-superpowers@previous version`) — do NOT advance `previous` for at least one full minor cycle.

## Pre-RC checklist

Before publishing the first `*-rc.0` under the `next` dist-tag (PLAN step 40a):

- [ ] `npm dist-tag add @sartoris/pi-superpowers@2.2.0 previous`
- [ ] `npm view @sartoris/pi-superpowers@previous version` prints `2.2.0`
- [ ] `npm i @sartoris/pi-superpowers@previous` in a clean temp dir opens a clean v2 session
- [ ] `npm pack` + `npx --package <tarball> pi-superpowers doctor --json` produces valid JSON
- [ ] All tests pass with no Anthropic credentials configured

## Trusted assets policy

Any file from the upstream repository that carries an executable marker — a shebang (`#!`) on the first line, an executable extension (`.sh`, `.cmd`, `.cjs`, `.js`, `.mjs`, `.bash`, `.zsh`, `.ps1`), or the `100755` git mode bit — is classified as an **executable asset** and treated as untrusted by default.

Before an executable asset may be copied into this repo or executed in any context (CI, local sessions, tests):

1. A human reviewer must read the file and record their approval in `.upstream-sync.json#trusted_assets`:
   ```json
   { "path/to/file": { "sha256": "<hex>", "reviewer": "<name>", "reviewed_at": "<iso8601>" } }
   ```
2. Run `npm run check-executable-assets` to verify the hash matches the recorded entry. The script exits 1 with `--strict` if any pending-review assets remain, so CI can enforce a closed gate once the initial review pass is complete.
3. Any re-fetch that produces a new SHA-256 for a previously-trusted path invalidates the trust entry. The file must be re-reviewed and the hash updated before it may be used again.
4. The port-helper script (planned, PLAN step 8a) refuses to copy any executable asset whose path+sha256 pair is not present in `trusted_assets`.

The inventory is generated and maintained by `scripts/check-executable-assets.ts` and written to `docs/executable-assets.json`.

## Protected agents and frontmatter schema

### What triggers schema rejection

Agent frontmatter is validated against `AgentFrontmatterSchema` in `extensions/_schemas.ts`. A frontmatter block is rejected (event `override.rejected_schema`) when any of these occur:

- `tools` contains a name not in the closed list (`read bash edit write grep find ls subagent state`). Uppercase Claude primitive names (`Read`, `Bash`, etc.) are **not** in the list and will fail.
- `tier` is anything other than `fast`, `standard`, or `reasoning` (e.g. `opus` fails).
- An unknown field is present (e.g. `mcpServer`); the schema is strict (`additionalProperties: false`).
- `name` or `description` are missing or empty.

The `model` field is open-ended (any non-empty string passes) — use literal model IDs freely.

### Interactive vs non-interactive override resolution

When a project- or user-scope file overrides a **protected** agent (`code-reviewer`, `security-reviewer`, `issue-validator`, `planner`, `architect`, `critic`, `bug-hunter`, `analyst`):

1. The agent body content is hashed (SHA-256) and looked up in `.pi/protected-agent-allowlist.json`.
2. **Hash match found** (`in_allowlist`): override is silently allowed.
3. **Hash not found** (`not_in_allowlist`): prompt in interactive contexts; fail closed in non-interactive.
4. **Allowlist file missing or invalid** (`allowlist_missing`): same as `not_in_allowlist`.
5. **Non-protected agent**: always allowed (`not_protected`).

### Adding an allowlist entry

Compute the SHA-256 of the agent file content, then add an entry to `.pi/protected-agent-allowlist.json`:

```json
{
  "path": ".pi/agents/code-reviewer.md",
  "content_sha256": "<64 hex chars>",
  "reason": "Custom review checklist approved by team lead",
  "reviewer": "you@example.com",
  "reviewed_at": "2026-05-21"
}
```

Commit the updated allowlist. The file is tracked despite `.pi/` being in `.gitignore` via the `!.pi/protected-agent-allowlist.json` exception.

## References

- `PLAN.md` — full rollout design
- `docs/EVENT-LOG.md` — event schema spec (low-cardinality enums, redaction rules)
- `docs/PI-TRANSLATION.md` — Claude-to-Pi primitive map
- `.upstream-sync.json` — upstream provenance
- `.allow-brand.json` — central brand-string allowlist
