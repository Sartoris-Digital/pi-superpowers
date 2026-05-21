# Pi Platform Tool Mapping

This table maps Claude Code tool names (the source vocabulary used by `obra/superpowers` skill content) to their Pi equivalents. The Pi runtime exposes tools via `@mariozechner/pi-coding-agent` (lowercase built-ins) plus extension-registered tools shipped by this package. See `docs/PI-TRANSLATION.md` for the canonical glossary.

| Claude Code primitive | Pi equivalent | Notes |
|---|---|---|
| Task | subagent | `subagent({ agent: "worker", task: "..." })` |
| Agent (parallel dispatch) | subagent (parallel mode) | `subagent({ tasks: [...] })` |
| Skill (skill invocation) | Auto-triggered or `/skill-name` | Pi loads skills from `./skills`; users invoke via slash prompts |
| TodoWrite | (inline) | Pi has no structured-todo primitive; ask the user inline |
| Read | read | File read by absolute path |
| Write | write | Create or overwrite file |
| Edit | edit | Exact-string replacement |
| Bash | bash | Shell command execution |
| Glob | find | Pi uses `find` for path-pattern enumeration |
| Grep | grep | Content search |
| EnterWorktree / ExitWorktree | n/a | Pi has no native worktree tool; use `git worktree` via `bash` |
| AskUserQuestion | (inline question) | No Pi structured-question primitive; ask inline |
| WebFetch / WebSearch | (via `bash` or `researcher` agent) | No first-class Pi web tools |

## Subagent Modes

Pi's `subagent` extension supports three dispatch modes:

### Single Mode
```
subagent({ agent: "worker", task: "Implement feature X following TDD" })
```

### Chain Mode (sequential stages)
```
subagent({
  chain: [
    { agent: "worker", task: "Implement feature X" },
    { agent: "code-reviewer", task: "Review changes from {previous}" }
  ]
})
```

### Parallel Mode (independent tasks)
```
subagent({
  tasks: [
    { agent: "worker", task: "Fix auth module" },
    { agent: "worker", task: "Fix payment module" }
  ]
})
```

## Bundled built-in tools (lowercase, from `@mariozechner/pi-coding-agent`)

- read
- bash
- edit
- write
- grep
- find
- ls

Agent frontmatter `tools:` fields and JSON examples must use these names exactly. Anything else fails `scripts/check-claude-primitives.ts`.

## Extension-registered tools (this package)

- subagent (single / parallel / chain dispatch)
- state (persistent state CRUD)
