#!/usr/bin/env bash
# Self-test for docs-truth predicate P19 (issue #74): docs may name only UI
# that exists. Drives scripts/check-doc-truth.sh in its P19-only mode
# (DOC_TRUTH_UI_FILES=<scratch doc>) and asserts both directions - a doc that
# names a nonexistent Settings section or control must FAIL naming the file and
# line, and docs that name real controls or Windows Settings pages must PASS.
# Runs under Git Bash on Windows and bash on Ubuntu. No pipelines feed grep -q
# (pipefail + SIGPIPE would fail open); output is captured, then matched.
set -u
cd "$(dirname "$0")/.." || exit 1
GATE=scripts/check-doc-truth.sh
tmp=$(mktemp -d) || exit 1
trap 'rm -rf "$tmp"' EXIT
failures=0
checks=0

# run_p19 <file>... : sets OUT and RC from the P19-only gate run.
run_p19() {
  OUT=$(DOC_TRUTH_UI_FILES="$*" bash "$GATE" 2>&1)
  RC=$?
}
expect_fail() { # <label> <must-contain>... (after run_p19)
  local label=$1; shift
  checks=$((checks + 1))
  if [ "$RC" -eq 0 ]; then
    echo "FAIL: $label - expected the gate to fail, it passed"; failures=$((failures + 1)); return
  fi
  local needle
  for needle in "$@"; do
    case "$OUT" in
      *"$needle"*) ;;
      *) echo "FAIL: $label - output does not name '$needle':"; echo "$OUT"; failures=$((failures + 1)); return ;;
    esac
  done
  echo "ok:   $label (failed as expected: $(printf '%s' "$OUT" | head -1))"
}
expect_pass() { # <label> (after run_p19)
  local label=$1
  checks=$((checks + 1))
  if [ "$RC" -ne 0 ]; then
    echo "FAIL: $label - expected the gate to pass (rc=$RC):"; echo "$OUT"; failures=$((failures + 1)); return
  fi
  case "$OUT" in
    *"docs-truth P19: OK"*) echo "ok:   $label" ;;
    *) echo "FAIL: $label - passed without the P19 OK line:"; echo "$OUT"; failures=$((failures + 1)) ;;
  esac
}

# (a) a nonexistent Settings section fails, naming file and line
a="$tmp/bad-section.md"
printf '# Guide\n\n1. Open the app\n2. Go to Settings → Vocabulary\n' > "$a"
run_p19 "$a"
expect_fail "Settings -> Vocabulary rejected" "$a:4" "Vocabulary"

# (a2) the other arrow spellings and a multi-level path are checked too
a2="$tmp/bad-arrows.md"
printf 'Use Settings -> Audio -> Input Device.\nOr Settings > Vocabulary.\n' > "$a2"
run_p19 "$a2"
expect_fail "ASCII arrow spellings rejected" "$a2:1" "$a2:2"

# (b) a fake quoted control fails, naming file and line
b="$tmp/bad-label.md"
printf '# Guide\n\n- Click "Test Microphone"\n' > "$b"
run_p19 "$b"
expect_fail 'Click "Test Microphone" rejected' "$b:3" "Test Microphone"

# (c) Windows Settings references and real app sections pass
c="$tmp/good.md"
{
  printf '1. Windows Settings → Apps → Installed apps\n'
  printf '2. Open Settings → Apps → Advanced app settings\n'
  printf '3. Settings → Privacy & security → Microphone\n'
  printf '4. Choose Settings → Audio Device, then Settings → Training & Vocabulary → Enable Training Mode\n'
  printf '5. Settings → Engine → Restart engine, or click "Restart engine"\n'
  printf '6. Click "Next", then click "Install" and "Run anyway"\n'
} > "$c"
run_p19 "$c"
expect_pass "Windows Settings pages and real app controls accepted"

# (d) the real guides pass
run_p19 docs/INSTALLATION.md docs/ADMIN_GUIDE.md docs/UPGRADE_GUIDE.md docs/USER_GUIDE.md docs/AIR_GAPPED_DEPLOYMENT.md radiology-electron/README.md radiology-electron/API.md radiology-electron/RELIABILITY.md
expect_pass "real guides pass P19"

# (e) the normal invocation (no override) still ends in the full OK line
checks=$((checks + 1))
OUT=$(bash "$GATE" 2>&1); RC=$?
case "$OUT" in
  *"docs-truth: OK"*) [ "$RC" -eq 0 ] && echo "ok:   full gate passes" || { echo "FAIL: full gate rc=$RC"; failures=$((failures + 1)); } ;;
  *) echo "FAIL: full gate did not report OK:"; echo "$OUT"; failures=$((failures + 1)) ;;
esac

echo "---"
if [ "$failures" -eq 0 ]; then
  echo "test-doc-truth-ui: OK ($checks checks)"
  exit 0
fi
echo "test-doc-truth-ui: FAILED ($failures of $checks checks)"
exit 1
