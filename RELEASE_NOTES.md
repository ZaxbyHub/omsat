# Release Notes — OMSAT-C v1.0.24

Windows x64 tester prerelease, 2026-12-13. The unsigned installer includes MedASR with sherpa-onnx, a standalone Python runtime, the required Microsoft VC++ runtime DLLs, and model notices. Installation and dictation work offline.

## Highlights

- New Session, window close, and Quit ask before discarding a note or an active capture. The app rechecks the confirmation if the capture or note changes and removes the reload actions from the packaged menu. ([#102](https://github.com/ZaxbyHub/omsat/pull/102))
- Choose Light, Dark, or System appearance. The updated interface improves Settings, Keyboard Help, recorder notices, and Training Mode layout.
- Restart the transcription engine from Settings. The app detects an unresponsive worker and recovers when it can.
- Training corrections are applied literally. The optional abbreviation and spelling stages protect common clinical terms and remain disabled by default.
- The Windows installer ships a verified MedASR model and a self-contained runtime. OpenVINO requires separately provisioned weights.

## Install

Download OMSAT-C-1.0.24-setup.exe and verify its SHA-256 with the attached manifest before running it. The verifier emits the manifest at `radiology-electron/release/INSTALLER_MANIFEST.md`. See the [Windows installation guide](https://github.com/ZaxbyHub/omsat/blob/v1.0.24/docs/INSTALLATION.md) for deployment and verification options.

See the [changelog](https://github.com/ZaxbyHub/omsat/blob/v1.0.24/CHANGELOG.md#1024---2026-12-13) for the complete change list.
