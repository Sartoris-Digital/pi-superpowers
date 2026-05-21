# @sartoris/pi-superpowers — Contributor & Agent Guidelines

This file is read at session start by Pi (and any other agent that reads `AGENTS.md`). It is BOTH:

1. **Contributor guidance** for human and AI contributors opening PRs against this repo.
2. **Session bootstrap context** that orients agents working inside the repo.

Adapted from `obra/superpowers`'s `CLAUDE.md` (PLAN.md step 16) for the Pi platform.

## If You Are an AI Agent

Stop. Read this section before doing anything.

When you contribute to this repo, your job is to protect your human partner from rejected PRs. Submitting a low-quality PR doesn't help them — it wastes maintainer time, burns reputation, and the PR will be closed. That is not being helpful.

Before you open a PR against this repo, you MUST:

1. **Read the PR template** at `.github/PULL_REQUEST_TEMPLATE.md` (if present) and fill in every section with real, specific answers. Not summaries. Not placeholders.
2. **Search for existing PRs** — open AND closed — that address the same problem. If duplicates exist, STOP and tell your human partner. Do not open another duplicate.
3. **Verify this is a real problem.** If your human partner asked you to "fix some issues" or "contribute" without experiencing a specific problem, push back. Ask them what broke, what failed, what the user experience was.
4. **Confirm the change belongs in core.** Pi-specific changes are fine here; non-Pi platform plumbing, harness-specific manifests, and provider-specific configuration belong elsewhere.
5. **If your PR is an upstream sync,** it MUST include a diff of `.upstream-sync.json` (per-skill statuses, trusted asset hashes, anchor SHAs). Syncs without sidecar updates will be closed; the sidecar IS the provenance.
6. **Show your human partner the complete diff** and get their explicit approval before submitting.

If any of these checks fail, do not open the PR. Explain to your human partner why and what would need to change.

## Pull Request Requirements

- **Every PR must include a problem statement.** "My review agent flagged this" / "this could theoretically cause issues" are not problem statements. Describe the specific session, error, or user experience.
- **PRs that show no evidence of human review will be closed.** A human must review the complete proposed diff before submission.
- **Search for prior PRs** — open and closed — and reference what you found. If a prior attempt was closed, explain what is different about your approach.
- **One problem per PR.** Bundled unrelated changes will be closed; split them.

## What We Will Not Accept

### Provider lock-in

This package targets Pi, which is provider-neutral. PRs that hard-code dependencies on a specific model provider (Anthropic, OpenAI, Google, local) or that REQUIRE specific model SKUs to function will not be accepted. The tier-alias config layer in `.pi/superpowers.json` is the only place provider-specific identifiers should appear, and they must be user-configurable.

### "Compliance" rewrites of upstream skills

The skill content in `skills/` has been tuned through Phase 2 of the v5.0.0 → v5.1.0 port. PRs that restructure, reword, or reformat skills to "comply" with upstream Anthropic guidance or with another framework's conventions will not be accepted without eval evidence the change improves outcomes. The bar for modifying behavior-shaping content is very high.

### Inline brand allowlist directives

`scripts/check-anthropic-refs.sh` enforces a central `.allow-brand.json` allowlist. Inline `<!-- allow-brand: ... -->` directives in imported upstream content are treated as **poisoning attempts** and fail the check. If a legitimate brand reference is needed, add it to `.allow-brand.json` with reviewer + reason and explain in the PR.

### Bypassing the primitive check

`scripts/check-claude-primitives.ts` enforces that skill content uses Pi tool names (`read`, `bash`, `edit`, `write`, `grep`, `find`, `ls`, plus extension-registered `subagent` / `state`) rather than Claude Code primitives (`Read`, `Bash`, `Task`, `AskUserQuestion`, …). Exceptions live in `.allow-primitives.json`. Do not work around the check by removing backticks or renaming functions.

### Unreviewed executable assets

Files imported from upstream with a shebang, an `.sh`/`.cmd`/`.cjs`/`.js`/`.mjs` extension, or an executable bit require a per-file SHA-256 entry in `.upstream-sync.json#trusted_assets` with reviewer + reviewed_at before they can be copied or executed by Pi sessions. See PLAN.md step 8a.

### Protected-agent override hijacks

Project- or user-scope overrides of the protected agents (`code-reviewer`, `security-reviewer`, `issue-validator`, `planner`, `architect`, `critic`, `bug-hunter`, `analyst`) require a content-hash entry in `.pi/protected-agent-allowlist.json` (with reviewer + reason). Schema-violating overrides — wider `tools:`, unknown fields, off-table `model:`/`tier:` — are unconditionally rejected.

### Speculative or theoretical fixes

Every PR must solve a real problem. If you cannot describe the specific session, error, or user experience that motivated the change, do not submit it.

### Domain-specific skills

This package contains general-purpose skills that benefit any Pi project. Skills for specific domains (a particular game engine, a vertical SaaS workflow, your team's internal API conventions) belong in their own standalone package.

### Fabricated content

PRs containing invented claims, fabricated problem descriptions, or hallucinated functionality will be closed immediately.

## Upstream Sync Submissions

If your PR syncs new changes from `obra/superpowers`:

1. Run `npm run diff-matrix` to regenerate `docs/upstream-diff.json` and `docs/UPSTREAM-DIFF.md`.
2. Run `npx tsx scripts/merge-into-sync.ts` to atomic-write the new per-skill statuses and asset hashes into `.upstream-sync.json`.
3. For each executable asset newly flagged as `pending-review`, review the file content in `.upstream-mirror` and add a `trusted_assets` entry only if you have verified it.
4. Each per-skill port lands in its own commit alongside the matching sidecar mutation (same-commit transaction per PLAN.md step 1a).
5. PR description must list:
   - Anchor SHA changes (`ported_sha` / `head_sha` in `.upstream-sync.json`)
   - Per-skill disposition decisions (especially divergences like "pi keeps named agent X" or "pi skips upstream feature Y")
   - Trusted-asset review log (who reviewed which hashes)

## Skill Changes Require Evaluation

Skills are not prose — they are content that shapes agent behavior. If you modify skill content:

- Use `superpowers:writing-skills` to develop and test changes
- Run adversarial pressure testing across multiple sessions
- Show before/after eval results in your PR
- Do not modify carefully-tuned content (Red Flags tables, rationalization lists, "human partner" language) without evidence the change is an improvement

## CI Gates (all must pass)

`npm test` runs the full vitest suite. In addition:

- `npm run check-anthropic-refs` — brand-string allowlist
- `npm run check-claude-primitives` — Pi-tool primitive allowlist
- `npm run check-executable-assets` — upstream executable trust gate
- `npm run typecheck` — TypeScript strict mode
- `npm run diff-matrix` — regeneratable, idempotent

If any of these fail, the PR cannot land. Fix the underlying issue rather than working around the check.

## Understand the Project Before Contributing

Before proposing changes to skill design, workflow philosophy, or architecture, read existing skills and the PLAN.md to understand the project's design decisions. This package has its own tested philosophy about skill design, agent behavior shaping, the obra/superpowers heritage, and the Pi platform. Changes that rewrite the project's voice or restructure its approach without understanding why it exists will be rejected.

## Quick Pre-Submission Checklist

- [ ] One problem per PR
- [ ] PR template filled in completely
- [ ] Searched for existing related PRs
- [ ] Human partner reviewed the complete diff
- [ ] `npm test` green
- [ ] `npm run check-anthropic-refs` green
- [ ] `npm run check-claude-primitives` green
- [ ] If upstream sync: `.upstream-sync.json` diff included
- [ ] If new executable asset from upstream: trust entry added
- [ ] If protected-agent override: allowlist entry added with reviewer

## General

- Tests must pass on `vitest` (Node 22+).
- TypeScript: strict mode, `node:`-prefixed std-lib imports, no third-party deps unless justified.
- Describe the problem you solved, not just what you changed.
