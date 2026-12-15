# OMSAT-C v1.0.25

Windows x64 tester prerelease. The installer bundles the MedASR ONNX model, vocabulary, standalone Python runtime, required DLLs and model notices. Test dictation offline after installation. The optional OpenVINO backend requires separately provisioned weights.

## Changes since v1.0.24

- Keep Stop reachable during recording and tie microphone feedback to the current attempt. [#104](https://github.com/ZaxbyHub/omsat/pull/104)
- Preserve live edits and apply corrections to the selected occurrence. [#105](https://github.com/ZaxbyHub/omsat/pull/105)
- Protect dictated values and clinical terms and show the state of the recognition pipeline. [#108](https://github.com/ZaxbyHub/omsat/pull/108)
- Show the note revision being handed off and confirm the revision actually copied. [#110](https://github.com/ZaxbyHub/omsat/pull/110)
- Keep multiline editing usable at zoom and improve keyboard and focus behavior. [#111](https://github.com/ZaxbyHub/omsat/pull/111)
- Evaluate recognition changes against paired synthetic captures. [#113](https://github.com/ZaxbyHub/omsat/pull/113)
- Distinguish unavailable Windows verification tools from invalid runtime files. [#114](https://github.com/ZaxbyHub/omsat/pull/114)
- Make the installer fallback and recording-loss regression checks deterministic. [#115](https://github.com/ZaxbyHub/omsat/pull/115)
- Stabilize the recording-loss visual check and exclude generated files from automated PR review. [#116](https://github.com/ZaxbyHub/omsat/pull/116) [#112](https://github.com/ZaxbyHub/omsat/pull/112)

## Install and test

Use `OMSAT-C-1.0.25-setup.exe` and verify its SHA-256 against the attached installer manifest. This is a tester build. Please try a synthetic dictation, edit while transcription completes, review the text before copying, and repeat at increased zoom.

[Full comparison](https://github.com/ZaxbyHub/omsat/compare/v1.0.24...v1.0.25)
