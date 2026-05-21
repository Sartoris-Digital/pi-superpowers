# Event Log Schema

Single-line JSON ("NDJSON") events emitted by the `pi-superpowers` extensions for observability, canary aggregation, and post-incident analysis. Specified per `PLAN.md` step 40d (round 4 schema-bounded redesign + round 5 redaction tightening).

> **Status:** schema spec. Implementation lands when `extensions/_events.ts` is written. This document is the contract that implementation must satisfy.

## Sink and lifecycle

- **Path:** `~/.pi/logs/superpowers/<session_id>.ndjson` — one file per Pi session, no cross-session contention.
- **Mode:** `O_APPEND`, no `fsync` per write. Failure is best-effort: on `ENOSPC`/`EACCES`/`EROFS`/`EMFILE`, log once to stderr at `warn`, set `event_log.disabled = true` for the session, and never block runtime.
- **Rotation:**
  - Per-file cap (`limits.eventLogMaxFileBytes`, default 10 MiB) → rotate to `<session_id>-<n>.ndjson`.
  - Per-directory cap (`limits.eventLogMaxBytes`, default 100 MiB) → delete oldest files first.
  - Per-file age (`limits.eventLogRetentionDays`, default 14 days) → delete.
  - Rotation scan runs at extension load.

## Envelope (every event has these fields)

```jsonc
{
  "ts": "2026-05-21T14:32:01.234Z",   // ISO 8601 UTC
  "session_id": "01HEXAMPLE...",      // ULID/UUID; same per Pi process
  "event": "subagent.dispatched",     // dot-namespaced enum, see below
  "category": "info",                 // info | migration | regression | security
  "subject": "subagent:worker"        // low-cardinality enum, see below
  // event-specific fields follow, schema-bounded
}
```

**Forbidden in every event:**

- Raw user prompts, model outputs, or any free-form natural-language content
- Absolute filesystem paths (must be redacted to `~/<rest>` or basename)
- Environment variable values
- API keys, tokens, secrets, provider error bodies
- Full stack traces (top frame + error class only)
- Hostnames, IP addresses, user emails

The event helper applies a **central redaction pass** before write:

1. Any path beginning with `$HOME` → `~`
2. Any other absolute path → basename only
3. Identifiers that must be retained for correlation (session IDs, content hashes) → preserved as-is
4. Free-form fields not in the declared event schema → **dropped silently** (no leak via "unknown field" channel)

## Subject enum (low-cardinality)

`subject` is a stable, low-cardinality string used for aggregation. Format: `<kind>:<name>`.

| Kind | Examples | Notes |
|---|---|---|
| `subagent` | `subagent:worker`, `subagent:code-reviewer` | The agent name being dispatched |
| `skill` | `skill:brainstorming`, `skill:writing-plans` | The skill being invoked |
| `extension` | `extension:bootstrap`, `extension:subagent` | The extension emitting the event |
| `override` | `override:code-reviewer` | The protected-agent name being override-checked |
| `worktree` | `worktree:<basename>` | Worktree directory basename only |
| `peer` | `peer:@mariozechner/pi-coding-agent` | Peer package name (no version in subject; version goes in fields) |
| `host` | `host:budget` | Host-wide budget signal |
| `loop` | `loop:persistence` | Persistence loop |
| `cli` | `cli:doctor`, `cli:status` | CLI subcommands |

Unknown subjects are rejected at write time.

## Categories

| Category | Meaning | Blocks canary promotion? |
|---|---|---|
| `info` | Normal operational signal | No |
| `migration` | Expected during v2→v3 migration (legacy config found, etc.) | No — counted separately as confirmation that doctor is working |
| `regression` | A real product defect (schema validation failed, peer check failed, host budget exceeded outside test) | **Yes** — any in canary blocks promotion |
| `security` | Security-relevant signal (override rejected, executable-asset hash mismatch) | Yes — investigated immediately |

## Event catalog

Each event below specifies its `category`, allowed `subject` kinds, and the schema-bounded fields that go alongside the envelope. Fields not listed are dropped by the redaction pass.

### Bootstrap

#### `bootstrap.injected`
- Category: `info`
- Subject kind: `extension`
- Fields:
  - `bootstrap_content_sha256: string` — hash of injected content (not the content itself)
  - `injection_point: "before_agent_start" | "first_user_message"`
  - `pi_version: string`

#### `bootstrap.skipped_resume`
- Category: `info`
- Subject kind: `extension`
- Fields:
  - `reason: "already_in_conversation" | "resume_with_history" | "compaction"`

#### `bootstrap.peer_check_failed`
- Category: `regression`
- Subject kind: `peer`
- Fields:
  - `peer_name: string`
  - `peer_version_installed: string | null`
  - `peer_version_required: string`

### Subagent

#### `subagent.dispatched`
- Category: `info`
- Subject kind: `subagent`
- Fields:
  - `mode: "single" | "parallel" | "chain"`
  - `tier: "fast" | "standard" | "reasoning"`
  - `parent_depth: number`
  - `tokens_reserved: number`

#### `subagent.completed`
- Category: `info`
- Subject kind: `subagent`
- Fields:
  - `duration_ms: number`
  - `tokens_used: number`
  - `exit: "ok" | "error" | "timeout"`

#### `subagent.failed`
- Category: `regression` (when not a user-cancellation) or `info` (cancellation)
- Subject kind: `subagent`
- Fields:
  - `reason: "spawn_failed" | "exit_nonzero" | "timeout" | "cancelled"`
  - `error_class: string` (no message body)

#### `subagent.budget_exceeded`
- Category: `regression` if `scope=host` outside tests; `info` if `scope=session`
- Subject kind: `subagent` or `host`
- Fields:
  - `scope: "session" | "host"`
  - `limit_name: string` (e.g. `maxConcurrentSubagents`, `hostMaxRuntimeSecPerHour`)
  - `limit_value: number`
  - `attempted: number`

#### `subagent.version_skew_detected`
- Category: `regression`
- Subject kind: `subagent`
- Fields:
  - `parent_version: string`
  - `child_version: string`
  - `parent_path: string` (basename-redacted)
  - `child_path: string` (basename-redacted)

#### `subagent.killswitch_active`
- Category: `security`
- Subject kind: `subagent`
- Fields:
  - `killswitch_mode: "safe" | "disabled"`

### Override (protected agent)

#### `override.allowed`
- Category: `info`
- Subject kind: `override`
- Fields:
  - `agent_name: string`
  - `override_source: "project" | "user"`
  - `content_hash_sha256: string`
  - `allowlist_match: true`

#### `override.prompt_shown`
- Category: `info`
- Subject kind: `override`
- Fields:
  - `agent_name: string`
  - `override_source: "project" | "user"`

#### `override.rejected_schema`
- Category: `security`
- Subject kind: `override`
- Fields:
  - `agent_name: string`
  - `override_source: "project" | "user"`
  - `violation: "widened_tools" | "unknown_field" | "off_table_model"`

#### `override.rejected_noninteractive`
- Category: `security`
- Subject kind: `override`
- Fields:
  - `agent_name: string`
  - `override_source: "project" | "user"`
  - `content_hash_sha256: string` (so the user can add it to the allowlist)

### Schema

#### `schema.legacy_config_found`
- Category: `migration` (NOT a regression — expected during v2→v3 transition)
- Subject kind: `cli` or `extension`
- Fields:
  - `file_basename: string`
  - `legacy_key: string` (the deprecated config key name; not the value)
  - `fix_available: boolean` (whether `doctor --fix` can rewrite it)

#### `schema.validation_failed`
- Category: `regression`
- Subject kind: `extension` or `cli`
- Fields:
  - `file_basename: string`
  - `schema_name: string` (e.g. `agent_frontmatter`, `superpowers_config`)
  - `violation_count: number`

### Drift

#### `drift.check_started`
- Category: `info`
- Subject kind: `cli`
- Fields:
  - `mode: "online" | "offline"`
  - `head_sha: string`

#### `drift.divergence_detected`
- Category: `info`
- Subject kind: `cli`
- Fields:
  - `tracked_skills_changed: number`
  - `new_upstream_skills: number`

### Worktree

#### `worktree.created`
- Category: `info`
- Subject kind: `worktree`
- Fields:
  - `via: "native_pi" | "git_worktree"`
  - `branch: string` (no full path)

#### `worktree.removed`
- Category: `info`
- Subject kind: `worktree`
- Fields:
  - `via: "git_worktree_remove"`

### Persistence

#### `persistence.iteration`
- Category: `info`
- Subject kind: `loop`
- Fields:
  - `loop_id: string`
  - `iteration: number`
  - `max_iterations: number`

#### `persistence.cap_hit`
- Category: `regression`
- Subject kind: `loop`
- Fields:
  - `loop_id: string`
  - `iterations_run: number`
  - `cap: number`

### Extension lifecycle

#### `extension.peer_check_failed`
- Category: `regression`
- Subject kind: `extension`
- Fields:
  - `extension_name: string`
  - `peer_name: string`
  - `peer_version_installed: string | null`
  - `peer_version_required: string`

### Log health

#### `log.heartbeat`
- Category: `info`
- Subject kind: `extension`
- Frequency: every 5 minutes during an active session
- Fields:
  - `disk_free_bytes: number`
  - `log_dir_bytes: number`
  - `write_errors_since_last: number`
  - `sink_disabled: boolean`

## Aggregation export (`superpowers status --json`)

Top-level shape:

```jsonc
{
  "schema_version": 1,
  "ts_generated": "2026-05-21T14:32:01.234Z",
  "window": { "since": "<iso>", "until": "<iso>" },
  "sessions": [
    { "session_id": "...", "started_at": "...", "events_total": 47 }
  ],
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
  "events_by_name": {
    "subagent.dispatched": 642,
    "bootstrap.injected": 5,
    "schema.legacy_config_found": 12
    // ...
  }
}
```

Defense-in-depth: `scripts/canary-collect.ts` applies a second redaction pass before aggregating into `docs/canary/<rc-version>/evidence.json`, and refuses to ingest a report missing the `health` field.

## Test obligations

When `extensions/_events.ts` is implemented:

1. **No-leak test:** construct events with secret-bearing prompts, env-var values, long stack traces, and absolute paths under `$HOME` and outside it. Read the resulting NDJSON file and assert that none of the secret strings appear verbatim.
2. **Drop-unknown-fields test:** call the event helper with a non-schema field; assert it does not appear in the output.
3. **Heartbeat test:** confirm `log.heartbeat` is emitted at the configured interval; `disk_free_bytes` and `log_dir_bytes` are present.
4. **Sink-failure test:** make `~/.pi/logs/superpowers/` unwritable; assert one stderr warning, then `event_log.disabled = true`, no exceptions reach the caller.
5. **Rotation test:** write events past `eventLogMaxFileBytes`; assert rollover to `<session_id>-1.ndjson`. Past `eventLogMaxBytes`, assert oldest deleted.

## References

- `PLAN.md` step 40d (event log design)
- `PLAN.md` step 40e (limits config)
- `docs/RUNBOOK.md` for alert thresholds and triage flow
- `extensions/_events.ts` (planned implementation)
- `scripts/canary-collect.ts` (planned aggregation tool)
