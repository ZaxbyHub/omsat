# Phase 2 Retrospective: Bundle Embedded Python Runtime (Air-Gapped)

## Metadata
- **Phase**: 2
- **Status**: COMPLETE
- **Commit**: `7f938de fix: bundle portable Python runtime for air-gapped deployment (v1.0.3)`
- **Date**: 2026-02-23

## Phase Metrics
| Metric | Value |
|--------|-------|
| total_tool_calls | ~180 |
| coder_revisions | 12 |
| reviewer_rejections | 3 |
| test_failures | 4 |
| security_findings | 0 |
| integration_issues | 2 |
| task_count | 8 |
| task_complexity | HIGH |

## Tasks Completed
- [x] 2.1: Create `bundle-python.js` build script for portable Python venv
- [x] 2.2: Update `electron-builder.yml` to include bundled Python venv in extraResources
- [x] 2.3: Update `getPythonExecutable()` in `index.ts` for bundled venv path resolution
- [x] 2.4: Add `patchPyvenvCfg()` for runtime portability of Python venv
- [x] 2.5: Pin all dependencies in `requirements.txt` with working versions
- [x] 2.6: Create `verify-backend-assets.js` validation script (12 assets)
- [x] 2.7: Fix `cleanDirectory()` to not delete `.pyd` files or `torch.testing`
- [x] 2.8: Build and validate full installer (1,514 MB, under 2GB acceptance criterion)

## Top Rejection Reasons
1. `cleanDirectory()` initially deleted `torch.testing` and `.pyd` files — broke PyTorch at runtime
2. Standard Python venvs are not portable — needed DLL copying and `pyvenv.cfg` patching
3. `optimum` module has no `__version__` attribute — import validation had to use `import optimum; print('OK')` instead

## Lessons Learned
1. **Windows Python venvs are NOT portable by default** — must bundle `python313.dll`, `python3.dll`, `vcruntime140.dll`, `vcruntime140_1.dll`, stdlib (`Lib/`), and DLLs directory, plus patch `pyvenv.cfg` at runtime to point to the actual install location.
2. **Never exclude `.pyd` files** — they are compiled Python extension modules (essentially Windows DLLs) required for C extensions like numpy, torch, etc.
3. **Test cleanup logic on actual package structures** — `torch.testing` is a legitimate subpackage, not a test directory. Only remove `tests/` and `test/` at the second level inside each site-package.
4. **Pin ALL dependency versions** — ML dependency stacks (torch + transformers + optimum + openvino) have tight version coupling. Floating versions will break.
5. **Validate minimum executable sizes carefully** — venv launcher stubs are ~250KB, not 3MB+ like full Python interpreters. Set size thresholds accordingly.

## Evidence
- Installer built: `OMSAT-C-Windows-1.0.3-Setup.exe` (1,514 MB)
- All 12 backend assets verified via `verify-backend-assets.js`
- TypeScript compilation clean
- Lint: PASS (biome)
- Secretscan: PASS (no findings)
- Security review: APPROVED (LOW risk)
