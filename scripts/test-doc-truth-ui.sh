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

# (a2) the other arrow spellings, and the first segment of a multi-level path, are checked too
a2="$tmp/bad-arrows.md"
printf 'Use Settings -> Audio -> Input Device.\nOr Settings > Vocabulary.\n' > "$a2"
run_p19 "$a2"
expect_fail "ASCII arrow spellings rejected" "$a2:1" "$a2:2"

# (b) a fake quoted control fails, naming file and line
b="$tmp/bad-label.md"
printf '# Guide\n\n- Click "Test Microphone"\n' > "$b"
run_p19 "$b"
expect_fail 'Click "Test Microphone" rejected' "$b:3" "Test Microphone"

# (b2) a real <h3> followed by extra words is not a section (exact match only)
b2="$tmp/bad-section-words.md"
printf 'Open Settings → Engine Status\nOr Settings → Audio Device Info\n' > "$b2"
run_p19 "$b2"
expect_fail "Settings -> <heading> + extra words rejected" "$b2:1" "$b2:2"

# (b3) a 3-character label is not exempted by the OS-label allowlist
b3="$tmp/bad-short.md"
printf 'Click "Xyz"\n' > "$b3"
run_p19 "$b3"
expect_fail 'Click "Xyz" rejected' "$b3:1" "Xyz"

# (b4) a fragment of a real label is not a control
b4="$tmp/bad-fragment.md"
printf 'Click "Vocab"\n' > "$b4"
run_p19 "$b4"
expect_fail 'Click "Vocab" rejected' "$b4:1" "Vocab"

# (b5) static heading text is not a clickable control
b5="$tmp/bad-heading.md"
printf 'Click "Backend Information"\n' > "$b5"
run_p19 "$b5"
expect_fail 'Click "Backend Information" rejected' "$b5:1" "Backend Information"

# (b6) a label spanning two allowlist entries is not an OS label
b6="$tmp/bad-composite.md"
printf 'Click "Next|Back"\n' > "$b6"
run_p19 "$b6"
expect_fail 'Click "Next|Back" rejected' "$b6:1" "Next|Back"

# (b7) an invented section that only starts with a Windows page name is checked
b7="$tmp/bad-os-prefix.md"
printf 'Open Settings → System Recovery Controls\nOpen Settings → Privacy Wizard\n' > "$b7"
run_p19 "$b7"
expect_fail "Windows page prefix + extra words rejected" "$b7:1" "$b7:2"

# (c) Windows Settings references and real app sections pass
c="$tmp/good.md"
{
  printf '1. Windows Settings → Apps → Installed apps\n'
  printf '2. Open Settings → Apps → Advanced app settings\n'
  printf '3. Settings → Privacy & security → Microphone\n'
  printf '4. Choose Settings → Audio Device, then Settings → Training & Vocabulary → Enable Training Mode\n'
  printf '5. Settings → Engine → Restart engine, or click "Restart engine"\n'
  printf '6. Click "Next", then click "Install" and "Run anyway"\n'
  printf '7. Click "Retry" or choose "Default Device" and select "Enable Training Mode"\n'
} > "$c"
run_p19 "$c"
expect_pass "Windows Settings pages and real app controls accepted"

# (c2) a broken label extractor (renderer dir with no source) fails closed,
# even for docs whose quoted labels are all OS-allowlisted
mkdir -p "$tmp/empty-renderer"
c2="$tmp/os-only.md"
printf 'Click "Next", then click "Install".\n' > "$c2"
OUT=$(DOC_TRUTH_RENDERER_DIR="$tmp/empty-renderer" DOC_TRUTH_UI_FILES="$c2" bash "$GATE" 2>&1); RC=$?
expect_fail "empty control-label list fails closed" "fewer than 20 control labels"

# (c3) comment, import and export lines in the renderer are not controls:
# the extractor would otherwise emit each such line whole (marker included),
# so a doc quoting that exact text must still fail
mkdir -p "$tmp/cm"
cp -R radiology-electron/src/renderer/src/. "$tmp/cm/"
{
  printf '// Phantom Slash Label\n'
  printf '/* Phantom Open Label\n'
  printf ' * Phantom Block Label\n'
  printf ' */\n'
  printf 'import Phantom Import Label\n'
  printf 'export Phantom Export Label\n'
  printf '%s\n' "  // return 'Ghost Literal Label'"
  printf '%s\n' '  /* was <b>Ghost Tag Label</b> */'
  printf '%s\n' '   * aria-label="Ghost Aria Label"'
  printf '%s\n' '  {/* was <b>Ghost Jsx Label</b> */}'
  printf 'imported Phantom Label\n'
  printf 'Phantom Mid // Label\n'
  printf '%s\n' '  // the old <h2> wrapper was removed'
  printf '%s\n' '  <button>Heading Survivor Label</button>'
  printf '%s\n' '  {/* note */}<button>After Comment Label</button>'
  printf '%s\n' '  {/* section */}<h3>'
  printf '%s\n' '    Phantom Heading Label'
  printf '%s\n' '  </h3>'
  printf '  <h3\tclassName="t">Phantom Tab Heading</h3>\n'
  printf '%s\n' '  {/* a */}{/* b aria-label="Phantom Double Label" */}'
  printf '%s\n' '  // x */ <button>Phantom Tail Label</button>'
  printf '%s\n' '  {/* a */} Bare Real Label'
  printf '%s\n' '  {/* a */}<button>Between Comments Label</button>{/* b */}'
  printf '%s\n' '  /*/ <b>Slash Star Ghost</b> */'
  printf '%s\n' '  {/* a */}{/* <b>Double Ghost</b> */}'
  printf '%s\n' '  {/*/ >Slash Jsx Ghost< */}'
  printf '%s\n' '  {/* a */ }{/* >Spaced Brace Ghost< */}'
  printf '%s\n' '  <h3' '    className="x"' '  >' '    Bare Open Heading Ghost' '  </h3>'
  printf '%s\n' '  <h6>Sixth Heading Ghost</h6>'
  printf '%s\n' '  {/* see http://x */}<b>Url Comment Real</b>'
  printf '%s\n' '  /* x' '*/ <b>Column Zero Real</b>'
  printf '%s\n' '  <h3>' '    Spaced Close Ghost' '  </h3 >' '  <b>After Spaced Close Real</b>'
  printf '%s\n' '  <b>Save &amp; Close</b>' '  <x aria-label="Real Aria Label"/>' "  <x aria-label='Real Sq Aria'/>"
  printf '%s\n' "  return 'Ret Label'" "  x ? 'Tern A' : 'Tern B'" "  f('Call Arg')" "  g(a, 'Comma Arg')" "  a && 'Amp Arg'" '  a | "Dq Label"'
  printf '%s\n' '  <b>Padded Label </b>' '  <b>A &amp; B &amp; C</b>' '  <b>X</b>'
} >> "$tmp/cm/components/SettingsPanel.tsx"
c3="$tmp/comment-labels.md"
{
  printf '1. Click "// Phantom Slash Label"\n'
  printf '2. Click "/* Phantom Open Label"\n'
  printf '3. Click "* Phantom Block Label"\n'
  printf '4. Click "import Phantom Import Label"\n'
  printf '5. Click "export Phantom Export Label"\n'
  printf '6. Click "Ghost Literal Label"\n'
  printf '7. Click "Ghost Tag Label"\n'
  printf '8. Click "Ghost Aria Label"\n'
  printf '9. Click "Ghost Jsx Label"\n'
  printf '10. Click "Phantom Heading Label"\n'
  printf '11. Click "Phantom Tab Heading"\n'
  printf '12. Click "Phantom Double Label"\n'
  printf '13. Click "Phantom Tail Label"\n'
  printf '14. Click "Slash Star Ghost"\n'
  printf '15. Click "Double Ghost"\n'
  printf '16. Click "Slash Jsx Ghost"\n'
  printf '17. Click "Spaced Brace Ghost"\n'
  printf '18. Click "Bare Open Heading Ghost"\n'
  printf '19. Click "Sixth Heading Ghost"\n'
  printf '20. Click "Spaced Close Ghost"\n'
  printf '21. Click on the "Phantom Control"\n'
  printf '22. Press "Bogus Press"\n23. Tap "Bogus Tap"\n24. Open "Bogus Open"\n25. Toggle "Bogus Toggle"\n26. Select "Bogus Select"\n27. Choose "Bogus Choose"\n'
  printf '28. Use the "Bogus Btn" button\n29. Use the "Bogus Dd" dropdown\n30. Use the "Bogus Link" link\n31. Use the "Bogus Tab" tab\n32. Use the "Bogus Menu" menu\n33. Use the "Bogus Cb" checkbox\n34. Use the "Bogus Tg" toggle\n'
  printf '35. Click "tern a"\n'
} > "$c3"
OUT=$(DOC_TRUTH_RENDERER_DIR="$tmp/cm" DOC_TRUTH_UI_FILES="$c3" bash "$GATE" 2>&1); RC=$?
expect_fail "labels found only on comment/import/export lines or in headings rejected" "$c3:1:" "$c3:2:" "$c3:3:" "$c3:4:" "$c3:5:" "$c3:6:" "$c3:7:" "$c3:8:" "$c3:9:" "$c3:10:" "$c3:11:" "$c3:12:" "$c3:13:" "$c3:14:" "$c3:15:" "$c3:16:" "$c3:17:" "$c3:18:" "$c3:19:" "$c3:20:" "$c3:21:" "$c3:22:" "$c3:23:" "$c3:24:" "$c3:25:" "$c3:26:" "$c3:27:" "$c3:28:" "$c3:29:" "$c3:30:" "$c3:31:" "$c3:32:" "$c3:33:" "$c3:34:" "$c3:35:"

# (c3b) a Settings section whose <h3> appears only in a comment is not a section
cp radiology-electron/src/renderer/src/components/SettingsPanel.tsx "$tmp/panel-cm.tsx"
{
  printf '%s\n' '  // <h3>Phantom Comment Section</h3>'
  printf '%s\n' '  {/* <h3>Phantom Jsx Section</h3> */}'
  printf '%s\n' '   * <h3>Phantom Block Section</h3>'
  printf '%s\n' '  <h3>Trailing Comment Section</h3> {/* note */}'
} >> "$tmp/panel-cm.tsx"
c3b="$tmp/comment-sections.md"
printf 'Open Settings → Phantom Comment Section\nOpen Settings → Phantom Jsx Section\nOpen Settings → Phantom Block Section\nOpen Settings → Engine\nOpen Settings → Trailing Comment Section\n' > "$c3b"
OUT=$(DOC_TRUTH_SETTINGS_PANEL="$tmp/panel-cm.tsx" DOC_TRUTH_UI_FILES="$c3b" bash "$GATE" 2>&1); RC=$?
expect_fail "Settings sections found only in comments rejected" "$c3b:1:" "$c3b:2:" "$c3b:3:"
case "$OUT" in *"$c3b:4"*|*"$c3b:5"*) echo "FAIL: a real section (Engine, or one followed by a comment) was rejected:"; echo "$OUT"; failures=$((failures + 1)) ;; esac

# (c4) the exclusion is anchored to the line start and needs the keyword as a
# whole word: real labels that start with "imported" or contain "//" still count
c4="$tmp/near-comment-labels.md"
printf 'Click "imported Phantom Label", then click "Phantom Mid // Label"\nClick "Heading Survivor Label"\nClick "After Comment Label"\nClick "Bare Real Label"\nClick "Between Comments Label"\nClick "Url Comment Real"\nClick "Column Zero Real"\nClick "After Spaced Close Real"\nClick "Save & Close"\nClick "Real Aria Label"\nClick "Real Sq Aria"\n' > "$c4"
printf 'Click "Ret Label"\nClick "Tern A"\nClick "Tern B"\nClick "Call Arg"\nClick "Comma Arg"\nClick "Amp Arg"\nClick "Dq Label"\nClick "Padded Label"\nClick "A & B & C"\nClick "X"\n' >> "$c4"
OUT=$(DOC_TRUTH_RENDERER_DIR="$tmp/cm" DOC_TRUTH_UI_FILES="$c4" bash "$GATE" 2>&1); RC=$?
expect_pass "labels that only resemble comment/import lines accepted"

# (d) the real guides pass
run_p19 docs/INSTALLATION.md docs/ADMIN_GUIDE.md docs/UPGRADE_GUIDE.md docs/USER_GUIDE.md docs/AIR_GAPPED_DEPLOYMENT.md radiology-electron/README.md radiology-electron/API.md radiology-electron/RELIABILITY.md
expect_pass "real guides pass P19"

# (e) the normal invocation (override cleared even if the caller exported it) still ends in the full OK line
checks=$((checks + 1))
OUT=$(env -u DOC_TRUTH_UI_FILES bash "$GATE" 2>&1); RC=$?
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
