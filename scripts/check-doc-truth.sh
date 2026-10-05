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

if [ "$fail" -eq 0 ]; then
  echo "docs-truth: OK (version $V)"
fi
exit "$fail"
