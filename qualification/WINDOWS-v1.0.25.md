# OMSAT-C v1.0.25 Windows qualification

The v1.0.25 release passed the synthetic installed-app journey, installer lifecycle checks, and repository suites on GitHub-hosted disposable Windows VMs on December 23, 2026. The candidate is the installer published from source commit `aaec17b58f8c030f4cfbe5ef8fcdf24f8102e880`. [Release](https://github.com/ZaxbyHub/omsat/releases/tag/v1.0.25) · [Qualification contract](https://github.com/ZaxbyHub/omsat/issues/100)

## Candidate identity

| Item | Verified SHA-256 |
| --- | --- |
| `OMSAT-C-1.0.25-setup.exe` (526,596,998 bytes) | `c5aa587343275f421e980d3d6fb105e94a3cb100e983ba96e4ad127ef9d3e7b6` |
| `OMSAT-C-1.0.23-setup.exe` (526,531,927 bytes, upgrade predecessor) | `761eaf6808fcee9052990a00af41e92a3e3e2dfe3efbdfebf2ec307cf296a9d3` |
| Bundled MedASR `model.int8.onnx` | `2c20f03265ee6144c566fd18b0f7bbb4f0d005d11ce9440dd641920210f4c33a` |
| Installed `python-runtime/omsat-payload-manifest.json` | `6d226c6d0cd250d6a123f8e49ec64aea18731bd883a8fee45697ec1e538a2946` |
| Installed `python-runtime/Scripts/python.exe` | `5f7b89a612c9b8af1d6456cdfcd1dbe5ca630849e79aebced9bee9a6694952ec` |

The runtime probe installed the verified candidate on a fresh image and hashed the installed payload manifest and interpreter without launching the app. The 3,876,592-byte manifest records the file hashes for 21,986 payload entries, including the loose members checked during installation. The installer SHA-256 binds the complete release artifact. [Runtime probe](https://github.com/ZaxbyHub/omsat/actions/runs/51354846451/job/158659580828) · [Candidate unpack implementation](https://github.com/ZaxbyHub/omsat/blob/aaec17b58f8c030f4cfbe5ef8fcdf24f8102e880/radiology-electron/scripts/runtime_payload.py#L768)

## Installed-app results

| Check | Recorded outcome |
| --- | --- |
| Clean install and upgrade | Passed. The candidate installed per user and upgraded in place from the pinned predecessor. The synthetic vocabulary survived upgrade and launch byte for byte. |
| Offline launch | Passed after both clean install and upgrade. The main window opened and closed cleanly with outbound traffic blocked for 45 installed executables. Connection controls verified the block and its removal. |
| Uninstall | Passed. The default uninstall removed the app and retained the synthetic vocabulary. Opt-in uninstall removed both the app and synthetic profile. |
| Packaged capture and editing | Passed. The installed app processed synthesized file-backed audio, surfaced an injected microphone disconnect, and recognized speech after retry. The final commit preserved the edit, selection, and `2.4 cm` measurement. Copy stayed disabled while the final transcription was pending. Apply Once corrected the selected occurrence only. |
| Native clipboard handoff | Passed. The denial left the native clipboard unchanged. Retry copied the final Unicode text exactly. The seeded wrong-sink and extra-live-track controls were both detected. |
| Engine restart | Passed. A second file-backed take produced recognized text in the same installed profile after engine readiness returned. |
| Cleanup | Passed. The logs confirm empty owned process jobs, removed installation and staging data, removed synthetic profiles, and removal of the journey's loopback listener. |

The lifecycle and journey runs used the `windows-2025-vs2026` runner image version `20261213.340.1`. Their exact workflow and script checkouts differ from the release source commit because they supply the test harness. The downloaded installer bytes match the candidate pin in both runs. [Lifecycle log](https://github.com/ZaxbyHub/omsat/actions/runs/51344210702/job/158623019675) · [Packaged journey log](https://github.com/ZaxbyHub/omsat/actions/runs/51351583021/job/158648310630)

## Acceptance evidence

| Criterion | Required receipt evidence | Observed Windows evidence |
| --- | --- | --- |
| AC1 · Installed capture, editing, and native handoff | `runs.journey.jobs.journey.phases` requires the journey checks, both detected controls, and verified cleanup. | [Packaged journey, attempt 1](https://github.com/ZaxbyHub/omsat/actions/runs/51351583021/attempts/1) |
| AC2 · Installer lifecycle and candidate-matched checks | `runs.lifecycle` binds both installers and all lifecycle phases. `runs.runtime` binds the installed runtime identity. `runs.suites.jobs` requires all four successful suite jobs. | [Lifecycle, attempt 1](https://github.com/ZaxbyHub/omsat/actions/runs/51344210702/attempts/1) · [Runtime, attempt 1](https://github.com/ZaxbyHub/omsat/actions/runs/51354846451/attempts/1) · [Suites, attempt 1](https://github.com/ZaxbyHub/omsat/actions/runs/51349725255/attempts/1) |

## Repository results

The Windows suite checkout `a3a1869481f6028413f23318147939263268c4fa` adds only the qualification workflow to the v1.0.25 source tree. These checks qualify that source tree. The installed journey separately exercises the released binary and bundled model. [Suite run](https://github.com/ZaxbyHub/omsat/actions/runs/51349725255) · [Source comparison](https://github.com/ZaxbyHub/omsat/compare/aaec17b58f8c030f4cfbe5ef8fcdf24f8102e880...a3a1869481f6028413f23318147939263268c4fa)

| Suite | Recorded outcome |
| --- | --- |
| [Full worker suite](https://github.com/ZaxbyHub/omsat/actions/runs/51349725255/job/158641945247) | 965 passed, 2 opt-in real-model skips. |
| [Worker protocol](https://github.com/ZaxbyHub/omsat/actions/runs/51349725255/job/158641945211) | 23 passed. |
| [Vitest, type checks, build, and visual sweep](https://github.com/ZaxbyHub/omsat/actions/runs/51349725255/job/158641945166) | 1,295 Vitest tests passed, 2 skipped. Both TypeScript projects, the build, and offline startup net-log passed. The visual sweep passed 117 tests. |
| [Dedicated real-model checks](https://github.com/ZaxbyHub/omsat/actions/runs/51349725255/job/158641944729) | The model hash matched. All 7 real-model smoke checks passed. The dedicated Electron capture and paired model gate passed. The worker path verified the reference and 15 scoped cases. |

The Vitest, full worker, and protocol job logs show hosted runner teardown. The dedicated model job also verified scratch removal. These suite jobs did not independently check for remaining processes or listeners.

The dedicated model job exercised the model-dependent cases skipped by the ordinary worker and Vitest jobs. Vitest also skipped one token-contrast check. The earlier journey attempt stopped on a punctuation-sensitive test selector, and the earlier runtime probe stopped at its inventory limit. Both attempts verified cleanup. [Journey diagnostic](https://github.com/ZaxbyHub/omsat/actions/runs/51350802460/job/158645633396) · [Runtime diagnostic](https://github.com/ZaxbyHub/omsat/actions/runs/51353806677/job/158655987088)

The suite result artifacts are scheduled to expire on March 23, 2027 UTC. The receipt preserves the checked outcomes and exact run, attempt, workflow, checkout, and job identities. [Suite artifacts](https://github.com/ZaxbyHub/omsat/actions/runs/51349725255#artifacts)

Physical microphones and headsets, human studies, and live destinations remain maintainer-gated under the program tracker. [Program tracker](https://github.com/ZaxbyHub/omsat/issues/101)

## Verify the receipt

The [pins file](windows-v1.0.25-pins.json) records the release identities and expected workflow, attempt, and job IDs. The [receipt workflow](../.github/workflows/windows-qualification-receipt.yml) runs on a disposable Windows image. It uses Actions run and job metadata, successful step outcomes, and explicit log markers from the pinned qualification jobs to generate and upload the [receipt](windows-v1.0.25-receipt.json). The offline verifier checks that the receipt agrees with the pins, that all required phases passed, and that both seeded journey controls were detected.

The collector verifies that the hosted suite checkout is a direct child of the release source and adds only the pinned suite workflow. The model job verifies its own model asset. The source suites do not measure the installed binary or runtime. The lifecycle and journey jobs verify the candidate installer, and the separate runtime job measures the installed payload and interpreter. The PR base is the parent of the release-preparation commit.

Run from the repository root:

```sh
node scripts/verify-windows-qualification.cjs qualification/windows-v1.0.25-pins.json qualification/windows-v1.0.25-receipt.json
npm --prefix radiology-electron test -- src/main/__tests__/closeout-packaged-journey.test.ts
npm --prefix radiology-electron test -- src/main/__tests__/closeout-qualification-receipt.test.ts
```

The default Vitest run verifies the evidence contract and exercises the sink and track assertions used by the installed harness. The manual [Windows packaged qualification workflow](../.github/workflows/windows-packaged-qualification.yml) sets `OMSAT_RUN_PACKAGED_WINDOWS_JOURNEY=1` to run the full pinned-installer journey on a disposable Windows image. It verifies the installer and model before exercising the app. An independent cleanup step checks the runner even if the acceptance step stops before its own cleanup.

The evidence runs used the exact [lifecycle workflow](https://github.com/ZaxbyHub/omsat/blob/bad56a06482c9d50c99722c38fcb218b1a0fe72b/.github/workflows/omsat-100-qualification.yml), [journey workflow](https://github.com/ZaxbyHub/omsat/blob/bdc7966cd887b01e23e6d7f3c7524c208152a0eb/.github/workflows/omsat-100-packaged-journey.yml), [runtime workflow](https://github.com/ZaxbyHub/omsat/blob/8ae3919382a0b9031bec3738155a91d082e214d4/.github/workflows/omsat-100-runtime-receipt.yml), and [suite workflow](https://github.com/ZaxbyHub/omsat/blob/a3a1869481f6028413f23318147939263268c4fa/.github/workflows/omsat-100-candidate-suites.yml).
