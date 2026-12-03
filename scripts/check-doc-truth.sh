#!/usr/bin/env bash
# Docs-truth gate (issue #23, G-1): doc claims vs tree reality.
# Encodes the acceptance predicates from the G-1 trace so a future
# version cut or feature change cannot silently re-introduce a doc
# that contradicts the shipped tree. Derived values come from
# radiology-electron/package.json — never hardcoded.
set -u
cd "$(dirname "$0")/.." || exit 1
fail=0
v() { printf 'DOCS-TRUTH-VIOLATION: %s\n' "$1" | tr -d '\\'; fail=1; }

# P19: docs name only UI that exists (issue #74; audit D-09, D-11). The
# guides once told users to open "Settings -> Vocabulary" and click "Test
# Microphone" - neither exists. A doc that names an app `Settings -> <section>`
# must name an <h3> heading of SettingsPanel.tsx (extracted here at check
# time, not hard-coded) - the section is the first path segment (up to the next
# arrow or delimiter) and must EQUAL a heading exactly, so trailing prose or
# extra words ("Settings -> Engine Status") do not pass - and a quoted control
# label in an instruction (Click/Press/Select/Choose/Tap/Toggle/Open "X", or
# "X" button/toggle/tab/...) must be the WHOLE text of something in non-test
# renderer source that a user can activate or select (see p19_labels).
#
# Scanned set: docs/*.md, radiology-electron/*.md and the root README.md (if
# present) and RELEASE_NOTES.md - the user/admin/upgrade guides and app READMEs, i.e. every
# place an end user or admin is told what to click in the app. Developer-process
# docs (CONTRIBUTING.md, PROJECT_RETROSPECTIVE.md, ...) quote GitHub or
# tracker UI, not the app, and are out of scope. CHANGELOG.md (history, and it
# quotes the predicate itself) and any file with a SUPERSEDED banner in its
# first 10 lines (historical records, same rule as P4/P8/P11) are skipped.
# DOC_TRUTH_UI_FILES (whitespace-separated paths) replaces the scanned set and
# runs ONLY P19 - used by scripts/test-doc-truth-ui.sh; unset for normal runs.
#
# Windows (not app) references are exempt by an explicit discriminator:
#   1. Settings arrows on a line containing "Windows Settings" are not
#      checked (quoted labels on that line still are);
#   2. a Settings arrow whose first section is a Windows Settings page
#      (P19_WINDOWS_PAGES below) is an OS reference, not an app section;
#   3. a quoted label that is an installer / SmartScreen / Windows dialog
#      button (P19_OS_LABELS below) is not looked up in the renderer.
# Limits: both lists are allowlists, so an app section or control that reuses
# one of those names (e.g. an app section called "System") is not checked;
# only the quoted-instruction and `Settings -> X` shapes are recognised -
# bold/backtick control names and prose ("the Vocabulary tab") are not. Only
# the FIRST quoted label right after a listed verb (optionally followed by
# "on"/"the") or right before a listed noun is checked: a second label joined by
# or/and (Click "A" or "B"), curly or single quotes, other verbs (Hit, Use,
# Clicking) and a quoted section straight after the arrow (Settings ->"X") are
# not checked. Only the section (the first segment after Settings) is
# checked; later segments (Settings -> Engine -> X) are not.
#
# Label rule (p19_labels): a quoted label passes only if it EQUALS (case
# sensitive, &amp; decoded) one of: a JSX text node `>LABEL<`; a bare JSX text
# line (only the label on the line); an exact aria-label="LABEL" / '...'; or a
# string literal right after ? : ( , | & or return (ternary / call / return
# value, e.g. {busy ? 'Wait' : 'Retry'}). Everything inside a heading
# (<h1>-<h6>, single or multi-line) is ignored, so static heading text and
# fragments ("Vocab") fail. On a line that starts a comment (//, /*, *, or a
# JSX {/* comment) only the code after the comment closes is read, before the
# heading tracking; import/export lines never count as bare text. Text after code on the same
# line (`foo(); // 'x'`) and the continuation lines of a multi-line comment
# that do not start with * (common in multi-line JSX {/* */} comments) are
# still read. Residual limits: line-based, not a JSX parser - a
# non-clickable <span>/<p>/<label> text or a string literal that is not a label
# (object value, title text) still counts as a control; text split across lines
# or mixed with {expressions} is not matched; the check proves the text exists
# as a standalone label, not that it is clickable.
P19_WINDOWS_PAGES='apps|system|privacy|privacy & security|windows update|update & security|accounts|network & internet|time & language|personalization|devices|bluetooth & devices|ease of access|accessibility|gaming'
# Pipe-separated, compared literally (case statement), never as a regex. "..." is
# the Windows Apps-list overflow menu and "omsat-c" the Windows installed-app
# entry named in the uninstall steps.
P19_OS_LABELS='next|back|install|finish|uninstall|yes|no|ok|cancel|close|run|more info|run anyway|...|omsat-c'

# p19_labels <renderer-dir>: prints one candidate control label per line (see
# the label rule above). Heading lines are skipped, including multi-line ones.
p19_labels() {
  find "$1" \( -name '*.ts' -o -name '*.tsx' \) -not -path '*/__tests__/*' -not -name '*.test.*' -print0 2>/dev/null \
    | xargs -0 awk -v sq="'" -v dq='"' '
      function emit(t,   i) {
        while ((i = index(t, "&amp;")) > 0) t = substr(t, 1, i) substr(t, i + 5); gsub(/^[[:space:]]+|[[:space:]]+$/, "", t)
        if (t != "") print t
      }
      function lits(s, q,   re, m) {
        re = "(return|[?:(,|&])[[:space:]]*" q "[^" q "]+" q
        while (match(s, re)) {
          m = substr(s, RSTART, RLENGTH); s = substr(s, RSTART + RLENGTH)
          m = substr(m, index(m, q) + 1); emit(substr(m, 1, length(m) - 1))
        }
      }
      BEGIN { bare = "^[[:space:]]*[^<>{}=;()`$" sq dq "]+[[:space:]]*$"
              arial = "aria-label=(" dq "[^" dq "]*" dq "|" sq "[^" sq "]*" sq ")" }
      FNR == 1 { inh = 0 }
      {
        line = $0; gsub(/\r/, "", line)
        # A line that starts a comment is read only from the code after the
        # comment closes (`{/* x */}<h3>` still opens a heading).
        while (line ~ /^[[:space:]]*(\/\/|\/?\*|\{\/\*)/) {
          if (line ~ /^[[:space:]]*\/\//) { line = ""; break }
          op = (match(line, /^[[:space:]]*\{?\/\*/) ? RLENGTH : 0)
          if ((ci = index(substr(line, op + 1), "*/")) == 0) { line = ""; break }
          line = substr(line, op + ci + 2); sub(/^[[:space:]]*\}/, "", line)
        }
        if (line ~ /^[[:space:]]*$/) next
        hs = (line ~ /<h[1-6]([[:space:]>]|$)/); he = (line ~ /<\/h[1-6][[:space:]]*>/)
        if (hs) { inh = !he; next }
        if (inh) { if (he) inh = 0; next }
        s = line
        while (match(s, />[^<>{}]+</)) { emit(substr(s, RSTART + 1, RLENGTH - 2)); s = substr(s, RSTART + RLENGTH - 1) }
        if (line ~ bare && line !~ /^[[:space:]]*(import|export)[[:space:]]/) emit(line)
        s = line
        while (match(s, arial)) {
          m = substr(s, RSTART + 11, RLENGTH - 11); s = substr(s, RSTART + RLENGTH)
          emit(substr(m, 2, length(m) - 2))
        }
        lits(line, sq); lits(line, dq)
      }'
}

p19() {
  local panel=${DOC_TRUTH_SETTINGS_PANEL:-radiology-electron/src/renderer/src/components/SettingsPanel.tsx}
  local rdir=${DOC_TRUTH_RENDERER_DIR:-radiology-electron/src/renderer/src}
  local headings f ln ref rest sec lbl d l lc labels nl
  nl=$'\n'
  [ -f "$panel" ] && [ -d "$rdir" ] || { v "P19: $panel or $rdir missing"; return; }
  # A line that starts a comment is dropped whole here (stricter than p19_labels,
  # which reads code after the close). Headings in a trailing comment or on the
  # continuation line of a multi-line comment, or inside a string literal, still
  # count as sections. Only a capitalised, unformatted `Settings` followed by an
  # arrow is recognised (`**Settings** ->` and lowercase `settings ->` are not).
  headings=$(tr -d '\r' < "$panel" | grep -vE '^[[:space:]]*(//|/?\*|\{/\*)' | grep -oE '<h3[^>]*>[^<{]+</h3>' | sed -E 's/<[^>]*>//g; s/&amp;/\&/g; s/^[[:space:]]+//; s/[[:space:]]+$//')
  [ -n "$headings" ] || { v "P19: no <h3> headings found in $panel"; return; }
  labels=$(p19_labels "$rdir")
  # Fail closed: an empty or implausibly small label list means the extractor
  # broke, and every app-control check below would be meaningless.
  [ "$(printf '%s\n' "$labels" | grep -c .)" -ge 20 ] || { v "P19: fewer than 20 control labels extracted from $rdir (extractor broken?)"; return; }
  local files
  if [ -n "${DOC_TRUTH_UI_FILES-}" ]; then
    files=$DOC_TRUTH_UI_FILES
  else
    files=$(ls docs/*.md radiology-electron/*.md README.md RELEASE_NOTES.md 2>/dev/null)
  fi
  for f in $files; do
    [ -f "$f" ] || { v "P19: file not found: $f"; continue; }
    head -10 "$f" | grep -E 'SUPERSEDED' >/dev/null 2>&1 && [ -z "${DOC_TRUTH_UI_FILES-}" ] && continue
    # (1) Settings -> <section>
    while IFS=: read -r ln rest; do
      [ -n "$ln" ] || continue
      ref=$(printf '%s' "$rest" | sed -E 's/^Settings[[:space:]]*>[[:space:]]*//; s/[[:space:].]+$//')
      lc=$(printf '%s' "$ref" | tr 'A-Z' 'a-z')
      printf '%s\n' "$lc" | grep -E "^($P19_WINDOWS_PAGES)\$" >/dev/null 2>&1 && continue
      sec=0
      while IFS= read -r h; do
        [ -n "$h" ] || continue
        [ "$ref" = "$h" ] && { sec=1; break; }
      done <<< "$headings"
      [ "$sec" -eq 1 ] || v "P19: $f:$ln: 'Settings -> $ref' is not a section of the Settings panel (valid: $(printf '%s' "$headings" | tr '\n' ';' | sed 's/;$//'))"
    done < <(tr -d '\r' < "$f" | sed 's/→/>/g; s/->/>/g' | grep -nE 'Settings[[:space:]]*>' | grep -v 'Windows Settings' \
              | awk -F: '{ ln=$1; line=substr($0, length($1)+2); while (match(line, /Settings[[:space:]]*>[[:space:]]*[^>(),;:*`|"<]+/)) { print ln ":" substr(line, RSTART, RLENGTH); line=substr(line, RSTART+RLENGTH) } }')
    # (2) quoted control labels in instructions
    while IFS=: read -r ln rest; do
      [ -n "$ln" ] || continue
      lbl=$(printf '%s' "$rest" | sed -E 's/^[^"]*"//; s/"[^"]*$//')
      l=$(printf '%s' "$lbl" | tr 'A-Z' 'a-z')
      # A label containing the separator could span two entries ("Next|Back").
      case "$l" in
        *'|'*) ;;
        *) case "|$P19_OS_LABELS|" in *"|$l|"*) continue ;; esac ;;
      esac
      case "$nl$labels$nl" in
        *"$nl$lbl$nl"*) ;;
        *) v "P19: $f:$ln: control label \"$lbl\" is not the whole text of a control in the renderer source ($rdir)" ;;
      esac
    done < <(tr -d '\r' < "$f" | grep -noiE '((click|press|select|choose|tap|toggle|open)[[:space:]]+(on[[:space:]]+)?(the[[:space:]]+)?"[^"]+"|"[^"]+"[[:space:]]+(button|toggle|checkbox|tab|menu|dropdown|link))' )
  done
}

if [ -n "${DOC_TRUTH_UI_FILES-}" ]; then
  p19
  [ "$fail" -eq 0 ] && echo "docs-truth P19: OK"
  exit "$fail"
fi

V=$(node -p "require('./radiology-electron/package.json').version" 2>/dev/null)
[ -n "$V" ] || { v "cannot read radiology-electron/package.json version"; exit 1; }

# P1: no exact-string version equality against an old release in user docs
hits=$(grep -rn '"1\.0\.15"' docs --include='*.md' 2>/dev/null | wc -l)
[ "$hits" -eq 0 ] || v "quoted 1.0.15 exact-match still present in docs/ ($hits hits)"

# P2: no string-equality detection snippets; range snippets present in the 3 guides
hits=$(grep -rnE '\-eq +"[0-9]+\.[0-9.]+"' docs --include='*.md' 2>/dev/null | wc -l)
[ "$hits" -eq 0 ] || v "string-equality version detection remains ($hits hits)"
for f in docs/UPGRADE_GUIDE.md docs/ADMIN_GUIDE.md docs/INSTALLATION.md; do
  grep -qE '\-ge +(\$required|\[version\])' "$f" 2>/dev/null || grep -q '\[version\]' "$f" 2>/dev/null \
    || v "$f has no range-comparison detection snippet"
done

# P3: installer filenames agree with package.json across the doc surface
bad=$(grep -rhoE 'OMSAT-C-[0-9]+\.[0-9]+\.[0-9]+-setup\.exe' docs RELEASE_NOTES.md PERFORMANCE.md radiology-electron/*.md 2>/dev/null \
  | grep -v "OMSAT-C-$V-setup.exe" | sort -u)
[ -z "$bad" ] || v "installer filename versions disagree with package.json $V: $bad"

# P4: shipped-product docs do not brand Whisper (banners citing the audit exempt)
for f in radiology-electron/README.md radiology-electron/PHASE7_2_IMPLEMENTATION_SUMMARY.md; do
  head -10 "$f" 2>/dev/null | grep -E 'SUPERSEDED.*(2026-09-23|#26|tracker)' >/dev/null 2>&1 && continue
  grep -qin 'whisper' "$f" 2>/dev/null && v "$f still brands Whisper"
done

# P5: no runtime-download promises outside README's build-time fetch-assets section
# (PRR-001: extended vocabulary per the approved plan; targeted phrases avoid the
# build-time fetch-assets collision; RELIABILITY.md documents runtime behavior)
scan=$(mktemp)
grep -rn -iE 'will be (re-)?downloaded|downloads the model|model is downloaded|is re-downloaded|fetch(es)? the (missing )?model|check(s)? for updates|phone.home' docs models radiology-electron/README.md radiology-electron/RELIABILITY.md PERFORMANCE.md RELEASE_NOTES.md --include='*.md' 2>/dev/null > "$scan"
hits=$(wc -l < "$scan")
[ "$hits" -eq 0 ] || v "runtime-download phrasing remains ($hits lines): $(head -1 "$scan")"
rm -f "$scan"

# P6: phantom userData paths (order-independent; hf_cache/ov_cache are real)
scan=$(mktemp)
grep -rnE 'OMSAT-C' docs radiology-electron/README.md RELEASE_NOTES.md --include='*.md' 2>/dev/null \
  | grep -E 'config\.json|[\\/]vocabularies([\\/ "]|$)|[\\/]cache([\\/ "]|$)' > "$scan"
hits=$(wc -l < "$scan")
[ "$hits" -eq 0 ] || v "phantom OMSAT-C userData paths remain ($hits lines): $(head -1 "$scan")"
rm -f "$scan"

# P7: every documented worker event exists in the sources
# (sources emit the bare name — _emit_event("ready"), "backend-status" — so
# match the NAME after the documented event/ prefix, same as the trace driver)
while IFS= read -r ev; do
  name=${ev#event/}
  grep -rqF "$name" radiology-electron/src/main radiology-electron/python/inference_worker.py 2>/dev/null \
    || v "RELIABILITY.md documents nonexistent event $ev"
done < <(grep -hoE 'event/[a-z-]+' radiology-electron/RELIABILITY.md 2>/dev/null | sort -u)
grep -q 'backend-changed' radiology-electron/RELIABILITY.md 2>/dev/null || v "RELIABILITY.md does not document event/backend-changed"

# P8: no Python 3.13 claims (the bundle is 3.11); CHANGELOG and bannered
# historical files may mention the past claim as history
hits=0
while IFS= read -r f; do
  head -10 "$f" 2>/dev/null | grep -q 'SUPERSEDED' && continue
  c=$(grep -cin 'python 3\.13' "$f" 2>/dev/null); c=${c:-0}
  hits=$((hits + c))
done < <(find docs scripts -name '*.md' 2>/dev/null; ls *.md 2>/dev/null | grep -v '^CHANGELOG.md$')
[ "$hits" -eq 0 ] || v "Python 3.13 claims remain outside historical records ($hits hits)"

# P9: tracked strays stay out
for s in test_indentation_fix.py test_results_task23.txt; do
  git ls-files --error-unmatch "$s" >/dev/null 2>&1 && v "tracked stray re-added: $s"
done

# P10: PERFORMANCE.md carries no removed-subsystem tokens
grep -qinE 'buffer.pool|feature_buffer' PERFORMANCE.md 2>/dev/null && v "PERFORMANCE.md documents the removed feature-array subsystem"

# P11: superseded banners survive on the QA-era reports
# (PRR-006: the banner must cite the audit — a content-free "SUPERSEDED" line is not a banner)
banner_ok() { head -10 "$f" 2>/dev/null | grep -E 'SUPERSEDED.*(2026-09-23|#26|tracker)' >/dev/null 2>&1; }
for f in PROJECT_RETROSPECTIVE.md REMEDIATION_REPORT.md radiology-electron/python/VERIFICATION_REPORT.md radiology-electron/PHASE7_2_IMPLEMENTATION_SUMMARY.md; do
  banner_ok || v "$f lost its SUPERSEDED banner (must cite the 2026-09-23 audit / tracker #26)"
done
for f in qa-final-pass-report.md indentation_verification_report.md; do
  [ -e "$f" ] && v "removed report re-appeared: $f"
done

# P12: USER_GUIDE matches the real shortcut surface
# (PRR-004: spacing-tolerant — the docs canonically write "Ctrl + X")
grep -q 'F2' docs/USER_GUIDE.md 2>/dev/null || v "USER_GUIDE does not document F2"
hits=$(grep -cE 'Ctrl[ ]*[+][ ]*(S|N|O|H)|Ctrl[ ]*[+][ ]*Shift[ ]*[+][ ]*S' docs/USER_GUIDE.md 2>/dev/null); hits=${hits:-0}
[ "$hits" -eq 0 ] || v "USER_GUIDE offers unbound shortcuts ($hits hits)"
hits=$(grep -cE '8[ ]*kHz|22[ ]*kHz|44[.]1[ ]*kHz' docs/USER_GUIDE.md 2>/dev/null); hits=${hits:-0}
[ "$hits" -eq 0 ] || v "USER_GUIDE documents a sample-rate selector ($hits hits)"

# P13: floors keep matching the tested (locked) versions
# (PRR-005: versions pass as ARGV, never interpolated into the JS source)
TS=$(node -p "require('./radiology-electron/package-lock.json').packages['node_modules/typescript'].version")
ZD=$(node -p "require('./radiology-electron/package-lock.json').packages['node_modules/zod'].version")
TN=$(node -p "require('./radiology-electron/package-lock.json').packages['node_modules/@types/node'].version")
node -e "
const [ts, zd, tn] = process.argv.slice(1);
const p = require('./radiology-electron/package.json').devDependencies;
const want = { typescript: '^' + ts, zod: '^' + zd, '@types/node': '^' + tn };
const bad = Object.entries(want).filter(([k, v]) => p[k] !== v);
if (bad.length) { console.error('floors drift: ' + JSON.stringify(bad)); process.exit(1); }" "$TS" "$ZD" "$TN" 2>/dev/null \
  || v "package.json dependency floors no longer match the tested lockfile versions"

# P14: every script path a doc tells the reader to run must exist
# (round-1 review finding: PERFORMANCE.md documented scripts/validate_benchmarks.py,
# which never existed; CHANGELOG is exempt as history)
scan=$(mktemp)
grep -rhoE '(scripts|tools)/[A-Za-z0-9_./-]+\.(py|ps1|sh|js)' \
  docs RELEASE_NOTES.md PERFORMANCE.md PROJECT_RETROSPECTIVE.md REMEDIATION_REPORT.md RUNTIME_MANIFEST.md OMSAT_C_Implementation_Plan.md radiology-electron/*.md 2>/dev/null \
  | sort -u > "$scan"
while IFS= read -r sp; do
  if [ -f "$sp" ] || [ -f "radiology-electron/$sp" ]; then
    continue
  fi
  # POSIX ERE has no lookahead: a ".json" path is extracted as its ".js"
  # prefix, so a flagged .js with an existing .json twin is that artifact.
  case "$sp" in
    *.js) [ -f "${sp%.js}.json" ] || [ -f "radiology-electron/${sp%.js}.json" ] || v "doc references nonexistent script $sp" ;;
    *) v "doc references nonexistent script $sp" ;;
  esac
done < "$scan"
rm -f "$scan"

# P15: the shipped app is asar-packaged — extraResources land at the
# resources ROOT (resources\python-runtime\, resources\data\); no
# resources\app\ directory exists in any install (final-critic finding).
# M-1 (issue #42): the install-test suite is a .ps1 the md-only scan never
# covered — every scripts/*.ps1 is now in the same predicate (grep -Hn keeps
# the filename in the hit line).
scan=$(mktemp)
grep -rn 'resources[\\/]app[\\/]' docs RELEASE_NOTES.md PERFORMANCE.md PROJECT_RETROSPECTIVE.md REMEDIATION_REPORT.md RUNTIME_MANIFEST.md radiology-electron/*.md 2>/dev/null > "$scan" || [ $? -eq 1 ]
for ps1f in scripts/*.ps1; do
  [ -e "$ps1f" ] || continue
  grep -Hn 'resources[\\/]app[\\/]' "$ps1f" 2>/dev/null >> "$scan" || [ $? -eq 1 ]
done
hits=$(wc -l < "$scan")
[ "$hits" -eq 0 ] || v "docs carry the impossible resources-app install prefix ($hits lines): $(head -1 "$scan")"
rm -f "$scan"

# P16: the forward-looking [Unreleased] CHANGELOG block gets the core
# doc-truth predicates (PRR-007: dated history is exempt; [Unreleased] ships)
scan=$(mktemp)
sed -n '/^## \[Unreleased\]/,/^## /p' CHANGELOG.md 2>/dev/null | sed '$d' > "$scan"
if [ -s "$scan" ] && grep -inE '"1\.0\.15"|will be (re-)?downloaded|downloads the model|python 3\.13|config\.json|[\\/]vocabularies([\\/ "]|$)|[\\/]cache([\\/ "]|$)' "$scan" >/dev/null 2>&1; then
  v "forward-looking [Unreleased] CHANGELOG block contains doc-truth violation patterns (quoted 1.0.15 / download promise / python 3.13 / phantom userData paths)"
fi
rm -f "$scan"

# P17: installer-manifest references cite the emitted path (M-1, issue #42).
# INSTALLER_MANIFEST.md is a build-time byproduct at
# radiology-electron/release/INSTALLER_MANIFEST.md (gitignored, written by
# scripts/build_and_verify_installer.py and scripts/verify_installer.py) —
# never a repo file a doc can cite bare. Same scan surface as P15 plus
# CHANGELOG.md; the exclusion tolerates both path separators and a literal
# dot only.
scan=$(mktemp)
grep -rn 'INSTALLER_MANIFEST' docs RELEASE_NOTES.md PERFORMANCE.md PROJECT_RETROSPECTIVE.md REMEDIATION_REPORT.md RUNTIME_MANIFEST.md CHANGELOG.md radiology-electron/*.md scripts/README.md --include='*.md' 2>/dev/null \
  | grep -Ev 'radiology-electron[\\/]release[\\/]INSTALLER_MANIFEST\.md' > "$scan" || [ $? -eq 1 ]
hits=$(wc -l < "$scan")
[ "$hits" -eq 0 ] || v "INSTALLER_MANIFEST references not tied to the emitted release path ($hits lines): $(head -1 "$scan")"
rm -f "$scan"

# P18: no control bytes in the shipped doc surface (M-1: a stray CR and a
# stray BEL both corrupted the CHANGELOG M-1 entry before this predicate
# existed). Only tab (09) and newline (0A) are allowed.
scan=$(mktemp)
LC_ALL=C grep -rnP '[\x00-\x08\x0b\x0c\x0d\x0e-\x1f\x7f]' CHANGELOG.md RELEASE_NOTES.md --include='*.md' 2>/dev/null >> "$scan" || [ $? -eq 1 ]
LC_ALL=C grep -rnP '[\x00-\x08\x0b\x0c\x0d\x0e-\x1f\x7f]' docs --include='*.md' 2>/dev/null >> "$scan" || [ $? -eq 1 ]
hits=$(wc -l < "$scan")
[ "$hits" -eq 0 ] || v "control bytes in the doc surface ($hits lines): $(head -1 "$scan")"
rm -f "$scan"

# P19: docs name only UI that exists (definition and rationale near the top of the file)
p19

if [ "$fail" -eq 0 ]; then
  echo "docs-truth: OK (version $V)"
fi
exit "$fail"
