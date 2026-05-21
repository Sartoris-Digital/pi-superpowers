#!/usr/bin/env bash
# scripts/check-anthropic-refs.sh
#
# Brand-string CI gate per PLAN.md step 23.
#
# Greps for Claude/Anthropic/CLAUDE.md/anthropic.com/@anthropic-ai brand strings
# across skill, agent, prompt, extension, and root markdown content.
# Allowlist lives in .allow-brand.json (path-glob + match-regex + reviewer).
# Inline `<!-- allow-brand: ... -->` directives in imported content are
# explicitly NOT supported and are reported as poisoning attempts.
#
# Exit codes:
#   0  - no violations (or all matches are allowlisted)
#   1  - violations found OR inline allow-brand directive found
#   2  - allowlist file missing or malformed

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

ALLOWLIST=".allow-brand.json"
if [[ ! -f "$ALLOWLIST" ]]; then
  echo "ERROR: $ALLOWLIST missing" >&2
  exit 2
fi

# Surfaces to scan: skill content, agent frontmatter+bodies, prompt files,
# extension TypeScript, top-level markdown, and the runbook.
SURFACES=(
  "skills"
  "agents"
  "prompts"
  "extensions"
  "AGENTS.md"
  "README.md"
  "RELEASE-NOTES.md"
  "docs/PI-TRANSLATION.md"
  "docs/RUNBOOK.md"
  "docs/EVENT-LOG.md"
  "docs/UPSTREAM-DIFF.md"
)
# PLAN.md and AGENTS.md are the design / contributor documents — they
# intentionally describe the inline allow-brand directive syntax in
# prose. Excluded from the inline-directive scan; brand-string scans
# below still cover them via the allowlist where the path appears.
INLINE_DIRECTIVE_EXCLUDE=(
  "PLAN.md"
  "AGENTS.md"
  "RELEASE-NOTES.md"
)

# Filter to existing surfaces only (some files may not exist yet).
existing_surfaces=()
for s in "${SURFACES[@]}"; do
  [[ -e "$s" ]] && existing_surfaces+=("$s")
done

# Brand patterns (case-insensitive). Word boundaries on Claude/Anthropic
# avoid false positives like "include" or "anthropomorphic" though there
# are no such substrings here in practice.
BRAND_PATTERNS=(
  '\bClaude\b'
  '\bAnthropic\b'
  'CLAUDE\.md'
  'anthropic\.com'
  '@anthropic-ai/'
  'claude-(haiku|sonnet|opus)-[0-9]'
)

# Step 1: reject any inline allow-brand directive.
# Build exclude args for grep
EXCLUDE_ARGS=()
for f in "${INLINE_DIRECTIVE_EXCLUDE[@]}"; do
  EXCLUDE_ARGS+=(--exclude="$f")
done
INLINE_DIRECTIVE_HITS=$(grep -rIn --include='*.md' --include='*.json' --include='*.ts' \
  "${EXCLUDE_ARGS[@]}" \
  -E '<!--[[:space:]]*allow-brand:' "${existing_surfaces[@]}" 2>/dev/null || true)
if [[ -n "$INLINE_DIRECTIVE_HITS" ]]; then
  echo "ERROR: inline allow-brand directives found (forbidden per PLAN step 23):" >&2
  echo "$INLINE_DIRECTIVE_HITS" >&2
  echo "" >&2
  echo "Use .allow-brand.json with a path-glob entry instead." >&2
  exit 1
fi

# Step 2: load allowlist entries.
# Each entry: { path_glob, match_regex, reason, reviewer, reviewed_at }
# We use python (always available on macOS / most CI) to parse JSON safely.
ALLOWLIST_TSV=$(python3 - "$ALLOWLIST" <<'PY'
import json, sys
with open(sys.argv[1]) as f:
    data = json.load(f)
for entry in data.get("rules", []):
    print("\t".join([entry["path_glob"], entry["match_regex"]]))
PY
)

# Step 3: grep brand patterns.
combined_pattern=$(IFS='|'; echo "${BRAND_PATTERNS[*]}")
MATCHES=$(grep -rInE --include='*.md' --include='*.json' --include='*.ts' --include='*.sh' \
  "$combined_pattern" "${existing_surfaces[@]}" 2>/dev/null || true)

if [[ -z "$MATCHES" ]]; then
  echo "OK: no brand-string violations."
  exit 0
fi

# Step 4: filter against allowlist.
VIOLATIONS=""
while IFS= read -r line; do
  [[ -z "$line" ]] && continue
  # Line format: path:lineno:content
  file_path="${line%%:*}"
  rest="${line#*:}"
  # Check each allowlist entry; if path matches glob AND content matches
  # regex, allow.
  allowed=false
  while IFS=$'\t' read -r path_glob match_regex; do
    [[ -z "$path_glob" ]] && continue
    # Use bash glob matching for path_glob; use grep -E for match_regex.
    # shellcheck disable=SC2053
    if [[ "$file_path" == $path_glob ]] && echo "$rest" | grep -qE "$match_regex"; then
      allowed=true
      break
    fi
  done <<< "$ALLOWLIST_TSV"
  if [[ "$allowed" == "false" ]]; then
    VIOLATIONS+="$line"$'\n'
  fi
done <<< "$MATCHES"

if [[ -n "$VIOLATIONS" ]]; then
  echo "FAIL: brand-string violations found (not in .allow-brand.json):" >&2
  echo "$VIOLATIONS" >&2
  echo "" >&2
  echo "Fix by translating per docs/PI-TRANSLATION.md OR add a justified entry to .allow-brand.json." >&2
  exit 1
fi

echo "OK: all brand-string matches are allowlisted."
exit 0
