# Phase 3 Retrospective: Installer Progress Feedback

## Metadata
- **Phase**: 3
- **Status**: COMPLETE
- **Commit**: `28b6fa1 feat: add installer progress feedback with custom NSIS warning page (v1.0.4)`
- **Date**: 2026-02-23

## Phase Metrics
| Metric | Value |
|--------|-------|
| total_tool_calls | ~70 |
| coder_revisions | 3 |
| reviewer_rejections | 0 |
| test_failures | 0 |
| security_findings | 0 |
| integration_issues | 1 |
| task_count | 4 |
| task_complexity | MEDIUM |

## Tasks Completed
- [x] 3.1: Create `build/installer.nsh` with custom NSIS hooks (customHeader, customPageAfterChangeDir, customInstall)
- [x] 3.2: Update `electron-builder.yml` with `include: build/installer.nsh`
- [x] 3.3: Bump version to 1.0.4 in `package.json`
- [x] 3.4: Build and validate installer (1,514 MB, all 12 assets verified)

## Top Rejection Reasons
1. Initial approach tried to use MUI macros (`MUI_PAGE_CUSTOM`, `MUI_HEADER_TEXT`) which aren't available when `installer.nsh` is loaded (before MUI2.nsh)
2. Had to discover that electron-builder compiles NSIS twice (once for uninstaller, once for installer) — all installer code must be guarded with `!ifndef BUILD_UNINSTALLER`

## Lessons Learned
1. **electron-builder's `installer.nsh` is included BEFORE MUI2.nsh** — cannot use MUI macros in function definitions. Must `!include "nsDialogs.nsh"`, `LogicLib.nsh`, `WinMessages.nsh` manually.
2. **electron-builder compiles NSIS twice** — once with `BUILD_UNINSTALLER` defined (uninstaller pass), once without (installer pass). Guard all installer-only code with `!ifndef BUILD_UNINSTALLER`.
3. **`SetDetailsPrint none` in `installSection.nsh` line 6** is why users see no progress — override with `SetDetailsPrint both` in `customInstall` macro.
4. **Available NSIS hooks in electron-builder**: `customHeader`, `customInit`, `customPageAfterChangeDir`, `customInstall`, `customFinishPage`, `customWelcomePage`. Use `Page custom` syntax (not MUI macros) for custom pages.
5. **Build artifacts in `.gitignore`**: The `build/` directory is in `.gitignore`, so `git add -f` is required to force-add `radiology-electron/build/installer.nsh`.

## QA Gates
- ✅ diff: No contract changes
- ✅ lint: PASS (biome, clean)
- ✅ secretscan: PASS (no findings)
- ✅ imports audit: N/A (config/build files only)
- ✅ General reviewer: APPROVED (LOW risk)
- ✅ Security-only reviewer: APPROVED (LOW risk — no privilege escalation, no external execution, no injection risks, no secrets)
- ⚠️ Verification tests: NOT RUN (NSIS scripts not unit-testable; validated via full build + manual inspection)
- ⚠️ Adversarial tests: NOT RUN (same reason — NSIS build scripts, not runtime code)

## Evidence
- Installer built: `OMSAT-C-Windows-1.0.4-Setup.exe` (1,514 MB)
- All 12 backend assets verified
- TypeScript compilation clean
- Custom warning page verified in NSIS script structure
