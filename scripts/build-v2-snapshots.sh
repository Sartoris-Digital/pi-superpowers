#!/usr/bin/env bash
# scripts/build-v2-snapshots.sh
#
# Builds dist/v2-skill-snapshots.tar.gz containing skills/, agents/, and
# prompts/ as they existed at the pre-v5.1.0-port tag (immutable v2
# baseline). Shipped with the npm package so that v3 users can roll back
# individual skills to their v2 form without needing git history.
#
# Invoked by prepublishOnly. Idempotent.
#
# PLAN.md step 40g.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

SNAPSHOT_TAG="${V2_SNAPSHOT_REF:-pre-v5.1.0-port}"
OUT_DIR="$REPO_ROOT/dist"
OUT_FILE="$OUT_DIR/v2-skill-snapshots.tar.gz"

# Verify the snapshot ref exists in the local git db.
if ! git rev-parse --verify "$SNAPSHOT_TAG^{commit}" >/dev/null 2>&1; then
  echo "ERROR: ref '$SNAPSHOT_TAG' not found." >&2
  echo "       Either tag the v2 baseline first or set V2_SNAPSHOT_REF in the environment." >&2
  exit 1
fi

SNAPSHOT_SHA=$(git rev-parse "$SNAPSHOT_TAG^{commit}")

mkdir -p "$OUT_DIR"

# `git archive` emits a tar of the tree at the ref. We grab three paths
# (skills/, agents/, prompts/) and gzip the combined stream.
TMP=$(mktemp "$OUT_FILE.tmp.XXXXXX")
trap 'rm -f "$TMP"' EXIT

git archive --format=tar "$SNAPSHOT_TAG" \
  skills agents prompts \
  | gzip -9 > "$TMP"

# Atomic rename.
mv "$TMP" "$OUT_FILE"
trap - EXIT

BYTES=$(wc -c < "$OUT_FILE" | tr -d ' ')
echo "wrote $OUT_FILE (${BYTES} bytes) from $SNAPSHOT_TAG @ $SNAPSHOT_SHA"
