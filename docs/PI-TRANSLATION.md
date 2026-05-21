# Pi Translation Glossary

Canonical mapping from Claude Code primitives to Pi equivalents. This is the source-of-truth for any skill, agent, or prompt content that was ported from `obra/superpowers`. Referenced by `scripts/check-claude-primitives.ts`.

## Tool name translation

Claude Code uses PascalCase tool names; Pi (via `@mariozechner/pi-coding-agent`) uses lowercase. Skill prose and agent frontmatter must use Pi names.

| Claude Code primitive | Pi equivalent | Notes |
|---|---|---|
| `Read` | `read` | File read by absolute path |
| `Edit` | `edit` | Exact-string replacement |
| `Write` | `write` | Create or overwrite file |
| `Bash` | `bash` | Shell command execution |
| `Grep` | `grep` | Content search (regex over files) |
| `Glob` | `find` | Path/pattern enumeration (Pi has no separate Glob) |
| `MultiEdit` | sequence of `edit` calls | Pi has no batched multi-edit; iterate |
| `NotebookEdit` | n/a | Jupyter notebook editing — no Pi equivalent. Document as unsupported in Pi. |
| `TodoWrite` / `TaskCreate` / `TaskUpdate` / `TaskList` / `TaskGet` / `TaskStop` / `TaskOutput` | inline todos in conversation OR Pi's task tool if available | Confirm against Pi's tool registry; otherwise drop the structured-todo step and ask the user inline. |
| `Task` (subagent dispatch) | `subagent` extension JSON shape | See "Subagent dispatch" below. |
| `AskUserQuestion` | inline natural-language question | No Pi structured-question primitive. Ask inline; do not gate the workflow on structured answers. |
| `EnterPlanMode` / `ExitPlanMode` | n/a | Plan-mode workflow is conversational in Pi; skills should describe the workflow without invoking a mode tool. |
| `WebFetch` | `bash` calling `curl`/`wget` (or Pi's web tool if registered) | Confirm against tool registry. |
| `WebSearch` | `bash` calling a search CLI, or external `document-specialist` agent | No first-class Pi web search. |
| `Skill` (invoke a skill by name) | `/<skill-name>` (Pi prompt) | Pi prompts ARE how skills are invoked. Skill prose should say "run `/skill-name`" not "invoke the Skill tool with name skill-name". |
| `SendMessage` (agent-to-agent) | `subagent` chain mode (sequential handoff with `{previous}` placeholder) | See `README.md#Subagent Usage`. |
| `EnterWorktree` / `ExitWorktree` | Pi's native worktree tool if present; otherwise `git worktree` via `bash` | Probe Pi tool registry per PLAN step 11; prefer native. |
| `Monitor` | n/a | Background process monitoring — replace with periodic `bash` polling or document gap. |
| `CronCreate` / `CronList` / `CronDelete` | n/a | No Pi cron primitive. Use system `crontab` via `bash` if needed. |
| `PushNotification` | n/a | No Pi notification primitive. Drop. |
| `LSP` | n/a | No Pi LSP tool. Skills can call `bash` with the project's typechecker (`tsc --noEmit`, `mypy`, etc.). |
| `ReadMcpResourceTool` / `ListMcpResourcesTool` | n/a | Claude Code MCP integration — no direct Pi equivalent. Drop or replace with Pi-extension calls. |
| `RemoteTrigger` | n/a | No Pi equivalent. Drop. |
| `ScheduleWakeup` | n/a | No Pi loop-pacing primitive. Persistence loops use the `persistence-engine` extension with its own iteration cap. |
| `ToolSearch` | n/a | Claude Code deferred-tool discovery — not applicable in Pi (all extensions register up front). |
| `ExitPlanMode` / planning gates | inline conversation | The plan IS the conversation. |

## Conceptual translation

| Claude Code concept | Pi equivalent |
|---|---|
| `CLAUDE.md` | `AGENTS.md` (Pi reads this file at session start) |
| `system-reminder` injected tag | session bootstrap content injected by the `extensions/bootstrap.ts` extension via `before_agent_start` |
| Named subagent dispatch (`Task(subagent_type="code-reviewer", ...)`) | `subagent({ agent: "code-reviewer", task: "..." })` — the `subagent` extension dispatches by name; pi keeps named agents as first-class. |
| `general-purpose` subagent | `worker` agent (pi's general-capability standard-tier agent) |
| Plugin marketplace install | `pi install npm:@sartoris/pi-superpowers` or `pi install <git-url>` |
| Anthropic API / Claude model | Pi provider layer (Claude, GPT, Gemini, local — chosen via tier aliases in `.pi/superpowers.json`) |
| `Skill` tool name resolution | `/skill-name` slash prompt OR direct invocation of skill content by the agent |
| Hooks (`session-start`, `PreToolUse`, etc.) | Pi extension lifecycle (`before_agent_start`, `context`, etc.) |

## Subagent dispatch

Pi's `subagent` extension supports three modes (verbatim from `README.md`):

**Single agent:**
```json
{ "agent": "worker", "task": "implement user authentication" }
```

**Parallel (independent tasks, up to 8 tasks / 4 concurrent):**
```json
{ "tasks": [
  { "agent": "worker", "task": "fix auth module" },
  { "agent": "worker", "task": "fix payment module" }
]}
```

**Chain (sequential handoff with `{previous}` placeholder):**
```json
{ "chain": [
  { "agent": "scout", "task": "find code related to auth" },
  { "agent": "planner", "task": "plan changes using {previous}" },
  { "agent": "worker", "task": "implement: {previous}" }
]}
```

When porting any skill or agent that uses Claude Code's `Task` tool, rewrite the dispatch in this JSON shape.

## Bundled tool registry (Pi)

The `@mariozechner/pi-coding-agent` package registers these built-in tools (lowercase):

- `read` — file read
- `bash` — shell exec
- `edit` — string replacement
- `write` — full file write
- `grep` — content search
- `find` — path enumeration
- `ls` — directory listing

Any tool name in skill/agent frontmatter `tools:` or in fenced JSON examples MUST be drawn from this list (plus extension-registered tools listed below). Anything else fails `scripts/check-claude-primitives.ts`.

## Extension-registered tools (this package)

| Extension | Tool name | Purpose |
|---|---|---|
| `extensions/subagent.ts` | `subagent` | Single / parallel / chain agent dispatch |
| `extensions/state-manager.ts` | `state` | Persistent state CRUD (read/write/clear/list) |

`persistence-engine`, `bootstrap`, and `orchestrator` do not register tools; they run via lifecycle hooks.

## What to do when a primitive has no Pi equivalent

1. **Prefer the closest functional substitute** from the table above.
2. **If no substitute exists** (e.g. `NotebookEdit`, `AskUserQuestion`), rewrite the skill prose to describe the workflow without naming the missing tool — typically by asking the user inline or by dropping the structured step entirely.
3. **Document the gap** in `docs/UPSTREAM-DIFF.md#missing-primitives` so future syncs don't re-introduce the reference.
4. **Never** fake a Pi tool name that doesn't actually exist. `scripts/check-claude-primitives.ts` validates against the closed list above.

## Per-skill changes log

When this glossary is applied to a specific skill, log the change here. (Populated as ports happen in Phase 2.)

| Skill | Primitives replaced | Notes |
|---|---|---|
| `dispatching-parallel-agents` | `Task(...)` → `subagent({tasks:[...]})` in "Dispatch in Parallel" code block | v5.1.0 Overview paragraph added; Pi sections (Independence Analysis, Background vs. Foreground, Tier Routing, Pi Platform Notes) preserved |

## References

- `README.md` for the user-facing Pi superpowers surface
- `.upstream-sync.json` for per-skill upstream provenance
- `extensions/_compat.ts` for the runtime peer-version guard (planned)
- `scripts/check-claude-primitives.ts` for the CI enforcement of this glossary (planned)
