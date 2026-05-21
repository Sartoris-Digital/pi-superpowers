#!/usr/bin/env bash
# scripts/sync-agent-from-skill.sh
#
# Regenerate agents/code-reviewer.md from the canonical persona file at
# skills/requesting-code-review/code-reviewer.md.
#
# PLAN.md step 13 (Pi-specific divergence): upstream v5.1.0 removed the
# named code-reviewer agent and merged the persona into the skill file.
# Pi keeps the named agent. To prevent drift between the agent file and
# the skill-file persona, this script regenerates the agent file body
# from the skill file body. The agent file's frontmatter (name,
# description, tier, model) is preserved.
#
# Wire into CI via tests/sync-agent-from-skill.test.ts (content-hash
# assertion).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SKILL="$REPO_ROOT/skills/requesting-code-review/code-reviewer.md"
AGENT="$REPO_ROOT/agents/code-reviewer.md"

[[ -f "$SKILL" ]] || { echo "ERROR: $SKILL missing" >&2; exit 1; }
[[ -f "$AGENT" ]] || { echo "ERROR: $AGENT missing" >&2; exit 1; }

# Extract existing agent frontmatter (between first two `---` lines).
FRONTMATTER=$(awk '
  /^---$/ { count++; print; if (count == 2) { exit } next }
  count >= 1 { print }
' "$AGENT")

# Extract skill body (everything after the second `---`, or the whole
# file if no frontmatter).
SKILL_BODY=$(awk '
  BEGIN { in_fm = 0; past_fm = 0; count = 0 }
  /^---$/ {
    count++
    if (count == 1) { in_fm = 1; next }
    if (count == 2) { in_fm = 0; past_fm = 1; next }
  }
  past_fm || (count == 0 && NR > 0 && in_fm == 0) { print }
' "$SKILL")

# If the skill file has no frontmatter at all, SKILL_BODY ends up containing
# everything; treat that as fine.

# Write atomically.
TMP=$(mktemp "${AGENT}.tmp.XXXXXX")
printf '%s\n\n%s' "$FRONTMATTER" "$SKILL_BODY" > "$TMP"
mv "$TMP" "$AGENT"

echo "regenerated $(realpath --relative-to="$REPO_ROOT" "$AGENT" 2>/dev/null || basename "$AGENT") from $(realpath --relative-to="$REPO_ROOT" "$SKILL" 2>/dev/null || basename "$SKILL")"
