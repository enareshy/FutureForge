#!/usr/bin/env bash
# Baseline safety net check (data-model rebuild, phase 1, step 1).
#
# 1. Runs the baseline flow tests twice, each on a freshly cloned database, and requires identical fingerprints.
# 2. Proves the net catches a regression: it breaks BOM where-used on purpose (in the working copy only), requires
#    the baseline tests to FAIL, and restores the file. If the broken code still passes, this script fails.
#
# Needs the PG* environment variables to point at a throwaway FutureForge test server (see db-guard.js).
set -euo pipefail

cd "$(dirname "$0")/.."
export FILE_STORAGE_PROVIDER=memory
TEST_FILE="server/tests/baseline-flows.test.js"
TARGET="server/services/bom/where-used.js"
WORK="$(mktemp -d)"
trap 'git checkout -- "$TARGET" 2>/dev/null || true; rm -rf "$WORK"' EXIT

run_tests() {
  BASELINE_FINGERPRINT_OUT="$1" node --test --test-concurrency=1 --test-reporter=spec "$TEST_FILE"
}

echo "== Run 1 (clean database) =="
run_tests "$WORK/run1.json"
echo "== Run 2 (clean database) =="
run_tests "$WORK/run2.json"
if ! cmp -s "$WORK/run1.json" "$WORK/run2.json"; then
  echo "::error::two runs from a clean database gave different results"
  diff "$WORK/run1.json" "$WORK/run2.json" || true
  exit 1
fi
echo "Both runs produced identical fingerprints."

echo "== Deliberately wrong where-used: the baseline tests must FAIL =="
# Make the sync where-used match every component except the one asked for (first occurrence only).
sed -i '0,/"l.child_object_id = ?"/s//"l.child_object_id <> ?"/' "$TARGET"
if git diff --quiet -- "$TARGET"; then
  echo "::error::the mutation did not change $TARGET (the code it targets has moved; update this script)"
  exit 1
fi
if run_tests "$WORK/mutant.json" >"$WORK/mutant.log" 2>&1; then
  tail -40 "$WORK/mutant.log"
  echo "::error::the baseline tests still pass with a deliberately wrong where-used: the safety net has a hole"
  exit 1
fi
echo "The baseline tests failed on the wrong where-used, as required:"
grep -E "^ℹ (tests|pass|fail)" "$WORK/mutant.log" || true
git checkout -- "$TARGET"
echo "OK: stable across runs and sensitive to a where-used regression."
