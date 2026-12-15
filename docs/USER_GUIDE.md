# OMSAT-C User Guide

## Table of Contents
1. [Getting Started](#getting-started)
2. [Interface Overview](#interface-overview)
3. [Recording Audio](#recording-audio)
4. [Transcription](#transcription)
5. [Medical Vocabulary](#medical-vocabulary)
6. [Settings](#settings)
7. [Troubleshooting](#troubleshooting)
8. [Keyboard Shortcuts](#keyboard-shortcuts)

## Getting Started

### Launching OMSAT-C

1. Double-click the **OMSAT-C** icon on your desktop, or
2. Click **Start Menu → OMSAT-C**, or
3. Run from installation directory: `%LOCALAPPDATA%\Programs\OMSAT-C\OMSAT-C.exe`

**First Launch:**
- Initial startup takes 5-10 minutes (model compilation)
- The status bar shows Initializing... while the engine loads
- Wait for the status bar to show Ready before recording

**Subsequent Launches:**
- Startup time: <60 seconds
- Previous settings are remembered (audio device, high-pass filter cutoff, window pin)

### System Requirements

- Windows 10/11 64-bit
- 4 GB RAM minimum (8 GB recommended)
- 2 GB free disk space
- Microphone (built-in or external)
- No internet connection required (air-gapped capable)

## Interface Overview

```
┌─────────────────────────────────────────────────────────────┐
│  OMSAT-C v1.0.25 · CLINICAL DICTATION        [pin] [?] [⚙]  │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│  ┌───────────────────────────────────────────────────────┐  │
│  │  Transcript                                    [Copy] │  │
│  │                                                       │  │
│  │    "Patient presents with acute chest pain..."        │  │
│  │                                                       │  │
│  │    Words: 8 · Chars: 47                              │  │
│  └───────────────────────────────────────────────────────┘  │
│                                             [New Session]   │
│                                                             │
│         ~~~~~~~~~~~ audio level visualizer ~~~~~~~~~~~      │
│                          ( ⏺ )                              │
│                                                             │
│  onnxruntime · MedASR                             ● Ready   │
└─────────────────────────────────────────────────────────────┘
```

- **Header:** OMSAT-C title, always-on-top pin toggle, keyboard help (`?`), and Settings buttons
- **Transcript panel:** Editable transcript text with a Copy button, word/character counts, and a New Session button
- **Record button:** Floating round button at the bottom center — a microphone icon when idle, a stop icon with an elapsed timer while recording
- **Audio visualizer:** Live input-level strip just above the record button
- **Status bar:** Runtime and model names on the left, Ready/Initializing indicator on the right

In a small or magnified window, scroll the working area to reach transcript actions. The recording control stays within reach, and the draft preview scrolls separately when it grows.

### Status Indicators

| What you see | Meaning | Action |
|--------------|---------|--------|
| "Starting OMSAT-C" screen with a spinner (and a percentage while the model loads) | The AI engine is loading; recording is not available yet | Wait |
| "Failed to start" screen with a **Retry** button | The engine could not start | Read the message, then click **Retry** |
| Status bar **Initializing...** (red, pulsing) | The engine is not ready | Wait for **Ready** |
| Status bar **Ready** (green) | Ready to transcribe | Start recording |
| Record button shows a stop icon and an elapsed timer | Recording audio | Speak clearly; click it or press `Space` to stop |

## Recording Audio

### Starting a Recording

1. Click the round **⏺ RECORD** button at the bottom of the window (or press `Space`)
2. The button changes to a stop icon and an elapsed timer appears under it
3. Speak clearly into your microphone
4. The audio level visualizer above the button shows your input in real-time

### Audio Quality Tips

- **Distance:** Keep microphone 6-12 inches from mouth
- **Environment:** Minimize background noise (you can also raise the high-pass filter cutoff in Settings)
- **Speaking:** Use normal conversational pace
- **Pauses:** Brief pauses (<2 seconds) are fine

### Stopping a Recording

1. Click the **⏹ STOP** button (the same round button), or press `Space` or `Esc`
2. Any remaining audio is processed automatically
3. Final text appears in the transcript area

### How Recording Works

- Recording runs continuously until you stop it — well suited to dictation and long-form notes
- While you speak, audio is decoded in overlapping 20-second windows, one every 18 seconds. Each window's final text is added to the transcript when it has been decoded (a "Processing..." indicator shows meanwhile)
- Between windows, a grey draft line under the transcript shows what has been heard so far, refreshed about every 6 seconds while the engine is not busy decoding a window (on a slow computer it updates less often). The draft is a preview only: it is replaced by the final text and is never part of the transcript, so editing or copying the transcript never includes it
- Audio is captured at a fixed 16 kHz sample rate, as required by the MedASR model — there is no sample-rate setting

## Transcription

### Viewing Results

Transcribed text appears in the main display area:
- **Live updates:** Final text is appended about every 18 seconds; the grey draft under the transcript previews the words in between
- **Editable transcript:** The transcript is a text field — fix typos directly at any time. Deleting *all* of the text while recording counts as a New Session: speech not yet added to the transcript, including the grey draft, is discarded, so the new session starts clean. That is typically up to about 18 seconds of speech, but more if decoding is running behind (a slow computer, or the engine reporting busy)
- **Counts:** Word and character counts are shown at the bottom of the transcript panel
- **Notices:** Messages appear as notifications in the bottom-right corner. Errors (a failed transcription, a recording that could not start, a dropped audio chunk, a disconnected microphone) stay until you dismiss them with their close (**X**) button; informational messages (no speech detected, the engine is busy and the chunk is being retried) disappear after about 5 seconds (the timer pauses while the notification is hovered or focused). Screen readers announce errors immediately and other messages politely

### Copying Transcripts

**Method 1:** Click **Copy** in the transcript panel to copy the committed note to the clipboard. During capture, **Copy finalized text** excludes the visibly labeled draft. The committed character count shows what is included.

Use **Stop and review** to wait for the final transcription and see any missing audio before copying. Review happens in the editor and never copies automatically. If the review is incomplete, **Copy available text** copies the committed text you can see.

If copying fails, choose **Retry** or **Select All** and copy the selection manually. If an app copy is still pending, it may replace manually copied text. Check the clipboard after it finishes. Clipboard confirmation applies to the revision you requested.

**Method 2:** Select text in the transcript field and copy with `Ctrl+C` (standard text-editing key)

### Transcript Persistence

OMSAT-C keeps the transcript for the current session only — there is no save or export dialog:
- The transcript stays while you use the application. **New Session** opens a confirmation before clearing it; idle `Esc` never discards it. The transcript is not written to disk when the application closes.
- To keep a transcript, copy it (see above) and paste it into your EMR, notes, or any document before closing
- Vocabulary corrections made in Training Mode *are* persisted (see [Medical Vocabulary](#medical-vocabulary))

## Medical Vocabulary

### Built-in Post-Processing

The worker renders spoken formatting and applies your saved vocabulary during post-processing.
- **VAD filtering** — the worker checks for speech when the optional Silero model loads. Otherwise that check is unavailable.
- **Spoken formatting** — dictated commands become formatting: say "period", "comma", "colon", "semicolon", "slash", "open/close parenthesis", "new line" or "new paragraph", and section headers such as "Findings" or "Impression" are written as headings ("Findings:")
- **Your vocabulary** — corrections taught in Training Mode are applied

Abbreviation expansion and clinical spell correction are **off**. Measured on real dictation they changed far more correct words than they fixed (for example "or" became "operating room" and "atraumatic" became "traumatic"). They can be switched back on for testing by setting `OMSAT_ABBREVIATIONS=1` or `OMSAT_SPELL_CORRECT=1` before starting OMSAT-C. The optional stages preserve measurement values and known clinical terms. The spelling stage leaves an ambiguous suggestion unchanged.

### Teaching OMSAT-C New Words (Training Mode)

Custom corrections are added by correcting the transcript itself:

1. Enable Training Mode: press `F2`, or open Settings → Training & Vocabulary → **Enable Training Mode**
2. Words in the transcript become clickable (words that already have a correction are underlined)
3. Click a misrecognized word
4. Type the correct spelling in the correction box and click **Save**
5. The word is replaced in the transcript and the correction is remembered for future sessions

Corrections are listed in the **Vocabulary Corrections** panel on the right, where each one can be removed with its × button. The panel also has a Manual Edit box for the full transcript.

### Vocabulary Best Practices

- Correct terms in Training Mode as they come up — corrections apply to future transcriptions
- Use consistent abbreviations
- Review corrections regularly and remove wrong ones
- Corrections are stored in `%APPDATA%\OMSAT-C\user_vocab.json` — back up this file to keep them safe

## Settings

Open Settings with the gear button in the header or press `Ctrl + ,`. The panel has seven sections.

### Audio Device

- Pick the input microphone from the dropdown, or leave **Default Device**
- Applies to the next recording (a recording already in progress keeps its current device)

### Audio Input Processing

- **High-pass filter cutoff (Hz):** 50-500 Hz, default 100 Hz
- Removes low-frequency rumble (HVAC, handling noise) before transcription
- Applies to the next recording

Capture always runs at a fixed 16 kHz; there is no sample-rate setting.

### Decoding (read-only)

- Decoding is greedy CTC, fixed for the MedASR model (the fastest option)
- In Settings → Decoding, see the initialization status for Silero VAD, abbreviation expansion, and clinical spelling. These statuses describe the current engine’s last initialization.
- **Disabled** means the stage was turned off. **Missing** or **failed** describes an unavailable dependency. **Unknown** means the current engine has not reported evidence yet.

### Training & Vocabulary

- **Enable Training Mode** toggle — equivalent to pressing `F2`
- See [Medical Vocabulary](#medical-vocabulary) for how corrections work

### Appearance

- **Theme:** Light, Dark, or System. In Settings → Appearance, select "Light", "Dark", or "System"
- System follows the light or dark setting of Windows and changes with it while the app is open
- The choice applies at once and is remembered the next time you start OMSAT-C; until you choose, the app uses Dark

### Engine

- **Restart engine** button — stops and relaunches the transcription engine, then reports the outcome beneath the button
- Use it when transcription misbehaves (stops responding, or keeps failing) while the status bar still shows Ready; you do not need to quit and reopen the app
- The button is disabled while a recording is in progress (stop the recording first) and while the restart request is being sent. It becomes available again as soon as the engine has been relaunched, which can be before the engine has finished loading
- From the moment you click it, the status bar shows Initializing... and the record button and `Space` cannot start a recording until the status bar shows Ready again
- Audio still being transcribed when the engine is stopped is lost
- Restarting does not change your settings or your saved vocabulary corrections

### Backend Information (read-only)

- Shows the runtime, device, and model reported for the current engine. The bundled engine runs MedASR on the CPU with sherpa-onnx.

## Troubleshooting

### Application Won't Start

**Symptom:** Nothing happens when clicking OMSAT-C  
**Solutions:**
1. Check if process is already running (Task Manager)
2. Restart computer and try again
3. Check Windows Event Viewer for errors
4. Reinstall application

### "Model Loading" Takes Too Long

**Symptom:** Stuck on the "Starting OMSAT-C" screen for >15 minutes  
**Solutions:**
1. First launch requires 5-10 minutes - be patient
2. Check Task Manager - python.exe should be using CPU
3. If stuck for more than 20 minutes, restart the engine. If startup reports missing OpenVINO weights, unset `INFERENCE_BACKEND` before relaunching OMSAT-C to use the bundled sherpa-onnx engine.
4. Check the logs for errors: `%APPDATA%\OMSAT-C\logs\main.log` and `%APPDATA%\OMSAT-C\worker.log`

### Poor Transcription Quality

**Symptom:** Many errors in the transcript  
**Solutions:**
1. Check microphone quality and positioning
2. Reduce background noise
3. Speak more clearly and slowly
4. Correct specialty terms in Training Mode to build your custom vocabulary
5. Check audio input levels in Windows settings

### Microphone Not Detected

**Symptom:** "No microphone found" error  
**Solutions:**
1. Check microphone is plugged in
2. Test in Windows Sound settings
3. Grant microphone permission to OMSAT-C
4. Try different USB port (for USB mics)

### Audio Stuttering/Dropouts

**Symptom:** Audio waveform shows gaps  
**Solutions:**
1. Close other applications
2. Try a different audio device in Settings → Audio Device
3. Check CPU usage (should be <80%)
4. Try different USB port

### "Python Worker Failed to Start"

**Symptom:** Error about Python process  
**Solutions:**
1. Choose Settings → Engine → Restart engine, or restart OMSAT-C
2. Check antivirus isn't blocking python.exe
3. Check `%APPDATA%\OMSAT-C\worker.log` for details
4. Reinstall if problem persists

### Medical Terms Not Recognized

**Symptom:** Medical words come out wrong  
**Solutions:**
1. Correct the term in Training Mode to add it to your vocabulary
2. Speak terms clearly
3. Check the logs if recognition suddenly degrades
4. Reinstall the application if the problem persists

## Keyboard Shortcuts

Text fields keep their native editing keys. When a button has focus, `Space` activates it. `F2`, `Ctrl + ,`, and `?` work from ordinary buttons and yield to focused text fields. An open dialog owns shortcuts. Use `Ctrl + ,` to close Settings or `?` to close Keyboard Help, and focus returns to the control that opened the dialog.

### Application Shortcuts

| Shortcut | Action |
|----------|--------|
| `Space` | Toggle record/stop |
| `Esc` | Stop recording. When a dialog is open, close that dialog. Idle `Esc` never clears the transcript. |
| `F2` | Toggle Training Mode (vocabulary correction) |
| `Ctrl + ,` | Open/close Settings |
| `?` (Shift + /) | Show/hide the keyboard help overlay |

### Window Keys (Electron default menu)

OMSAT-C keeps Electron's default menu, hidden by default — press `Alt` to reveal the menu bar. The following keys come from that Electron default menu, not from OMSAT-C itself:

| Shortcut | Action |
|----------|--------|
| `Ctrl + R` | Reload the window (Electron default menu) |
| `F11` | Toggle fullscreen (Electron default menu) |
| `Ctrl + =` | Zoom in (Electron default menu) |
| `Ctrl + -` | Zoom out (Electron default menu) |
| `F12` | Open developer tools (development builds only; Electron default View menu) |

### Text Editing (standard keys)

The following standard Chromium text-editing keys work inside text fields such as the transcript:

| Shortcut | Action |
|----------|--------|
| `Ctrl + C` | Copy selected text (standard text-editing key) |
| `Ctrl + X` | Cut selected text (standard text-editing key) |
| `Ctrl + V` | Paste (standard text-editing key) |
| `Ctrl + A` | Select all text (standard text-editing key) |
| `Ctrl + Z` | Undo (standard text-editing key) |

### Accessibility

| Shortcut | Action |
|----------|--------|
| `Tab` | Move focus between controls |
| `Space` / `Enter` | Activate the focused button |
| `Alt + F4` | Close application (Windows standard) |

## Tips for Best Results

### Before Your Session

1. ✅ Test microphone audio levels in Windows Sound settings
2. ✅ Minimize background noise
3. ✅ Correct specialty terms in Training Mode
4. ✅ Close unnecessary applications
5. ✅ Verify the status bar shows **Ready**

### During Your Session

1. 🎯 Speak at normal conversational pace
2. 🎯 Enunciate medical terms clearly
3. 🎯 Use consistent terminology
4. 🎯 Pause briefly between major sections
5. 🎯 Watch the live transcript and correct mistakes as you go

### After Your Session

1. 📋 Review transcript for errors
2. 📋 Copy and paste into EMR/chart
3. 📋 Copy any transcript you need before closing — OMSAT-C keeps transcripts for the current session only
4. 📋 Review vocabulary corrections (saved automatically to `user_vocab.json`)
5. 📋 Close application properly

## Getting Help

### In-Application Help

- **Keyboard Help:** Click the **?** button in the header (or press `?`) for the shortcut reference
- **Tooltips:** Hover over buttons for descriptions
- **Status Messages:** Read the status bar and the notifications in the bottom-right corner (errors stay until dismissed)

### Documentation

- **User Guide:** This document (`docs/USER_GUIDE.md`)
- **Installation:** `docs/INSTALLATION.md`
- **Troubleshooting:** See Troubleshooting section above
- **FAQ:** `docs/FAQ.md` (if available)

### Support

For technical support:
1. Check this user guide
2. Review troubleshooting steps
3. Check logs: `%APPDATA%\OMSAT-C\logs\main.log` (main process) and `%APPDATA%\OMSAT-C\worker.log` (Python worker)
4. Contact your IT department
5. File issue with logs attached

## Privacy & Security

### Data Handling

- ✅ All processing occurs locally on your machine
- ✅ No audio sent to cloud services
- ✅ No internet connection required
- ✅ Transcripts are held in memory for the current session only
- ✅ No telemetry or analytics collected

### Data Locations

Application data lives under `%APPDATA%\OMSAT-C`:

| Item | Path | Purpose |
|------|------|---------|
| Vocabulary corrections | `user_vocab.json` | Your Training Mode corrections |
| Model cache | `hf_cache` | Model files used by the inference worker (includes the `ov_cache` subfolder for OpenVINO kernels) |
| Main log | `logs\main.log` | Electron main-process log |
| Worker log | `worker.log` | Python inference worker log |

Do not delete the model cache — the application is designed to run offline and cannot re-fetch model files.

### HIPAA Considerations

- OMSAT-C processes PHI entirely locally
- No data leaves the workstation
- Suitable for air-gapped clinical environments
- Keep your installation up to date through your IT department

---

**Version:** 1.0.25\
**Last Updated:** 2026-12-13\
**Document:** docs/USER_GUIDE.md
