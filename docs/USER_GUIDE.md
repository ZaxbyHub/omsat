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
- Status indicator shows "LOADING" then "COMPILING"
- Wait for "READY" status before using

**Subsequent Launches:**
- Startup time: <60 seconds
- Previous settings are remembered

### System Requirements

- Windows 10/11 64-bit
- 4 GB RAM minimum (8 GB recommended)
- 2 GB free disk space
- Microphone (built-in or external)
- No internet connection required (air-gapped capable)

## Interface Overview

```
┌─────────────────────────────────────────────────────────────┐
│  OMSAT-C v1.0.15                                    [─][□][×] │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│  ┌───────────────────────────────────────────────────────┐  │
│  │                                                       │  │
│  │              Transcript Display Area                  │  │
│  │                                                       │  │
│  │    "Patient presents with acute chest pain..."       │  │
│  │                                                       │  │
│  └───────────────────────────────────────────────────────┘  │
│                                                             │
│  Status: [READY]  Confidence: 94%  Latency: 420ms          │
│                                                             │
│  ┌─────────────────┐  ┌─────────────────┐  ┌────────────┐  │
│  │   🎙️ RECORD    │  │   ⏹️ STOP      │  │  📋 COPY   │  │
│  └─────────────────┘  └─────────────────┘  └────────────┘  │
│                                                             │
│  [Settings] [Vocabulary] [Help]                            │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

### Status Indicators

| Status | Color | Meaning | Action |
|--------|-------|---------|--------|
| LOADING | Yellow | Application starting | Wait |
| COMPILING | Orange | Model compiling (first run) | Wait 5-10 min |
| READY | Green | Ready to transcribe | Start recording |
| RECORDING | Red | Recording audio | Speak clearly |
| PROCESSING | Blue | Transcribing | Wait |
| ERROR | Red | Problem occurred | Check message |

## Recording Audio

### Starting a Recording

1. Click the **🎙️ RECORD** button (or press `Ctrl+R`)
2. Wait for the status to change to "RECORDING"
3. Speak clearly into your microphone
4. The audio waveform will display in real-time

### Audio Quality Tips

- **Distance:** Keep microphone 6-12 inches from mouth
- **Environment:** Minimize background noise
- **Speaking:** Use normal conversational pace
- **Pauses:** Brief pauses (<2 seconds) are fine

### Stopping a Recording

1. Click the **⏹️ STOP** button (or press `Ctrl+S` or `Space`)
2. Transcription will begin automatically
3. Results appear in the transcript area

### Recording Modes

**Continuous Mode (Default):**
- Records until you click STOP
- Best for: Dictation, long-form notes

**Chunked Mode:**
- Automatically processes 8-second segments
- Best for: Real-time transcription, live patient encounters

## Transcription

### Viewing Results

Transcribed text appears in the main display area with:
- **Confidence score:** Percentage (90%+ is excellent)
- **Latency:** Processing time in milliseconds
- **Medical terms:** Automatically highlighted

### Copying Transcripts

**Method 1:** Click **📋 COPY** button to copy all text  
**Method 2:** Select text with mouse, then `Ctrl+C`  
**Method 3:** Right-click transcript → Copy

### Saving Transcripts

1. Click **File → Save Transcript** (or `Ctrl+Shift+S`)
2. Choose location and filename
3. Formats available:
   - `.txt` - Plain text
   - `.json` - Full transcript with metadata
   - `.rtf` - Rich text (preserves formatting)

### Confidence Indicators

| Confidence | Color | Interpretation |
|------------|-------|----------------|
| 95-100% | Green | Highly reliable |
| 85-94% | Yellow | Good, review recommended |
| 70-84% | Orange | Fair, definitely review |
| <70% | Red | Poor, manual transcription advised |

## Medical Vocabulary

### Built-in Vocabularies

OMSAT-C includes medical terminology databases:
- **RADLEX** - Radiology Lexicon (default)
- **Abbreviations** - Common medical abbreviations

### Adding Custom Vocabulary

1. Click **Vocabulary → Manage**
2. Click **Add New**
3. Enter:
   - **Term:** Word or phrase to recognize
   - **Expansion:** Full text (for abbreviations)
   - **Category:** Medical specialty
4. Click **Save**

### Importing Vocabulary Files

1. Prepare a JSON file:
```json
{
  "terms": [
    {"term": "CTPA", "expansion": "CT Pulmonary Angiography"},
    {"term": "PE", "expansion": "Pulmonary Embolism"}
  ]
}
```

2. Click **Vocabulary → Import**
3. Select your JSON file
4. Review imported terms
5. Click **Confirm**

### Vocabulary Best Practices

- Add specialty-specific terms before use
- Use consistent abbreviations
- Review and update regularly
- Back up custom vocabularies (`%APPDATA%\OMSAT-C\vocabularies`)

## Settings

### Audio Settings

**Microphone Selection:**
- Settings → Audio → Input Device
- Select from available microphones
- Test with "Test Microphone" button

**Sample Rate:**
- Default: 16 kHz (recommended)
- Options: 8 kHz, 16 kHz, 22 kHz, 44.1 kHz

**Chunk Size:**
- Default: 8 seconds
- Smaller: Lower latency, more overhead
- Larger: Higher latency, more efficient

### Display Settings

**Font Size:**
- Small, Medium (default), Large, Extra Large

**Theme:**
- Light mode
- Dark mode (default)
- High contrast

**Confidence Display:**
- Show confidence percentages: On/Off
- Highlight low confidence: On/Off

### Transcription Settings

**Auto-Copy:**
- Copy to clipboard after each transcription: On/Off

**Auto-Save:**
- Save transcripts automatically: On/Off
- Location: Choose directory

**Post-Processing:**
- Auto-capitalize sentences: On
- Add punctuation: On
- Expand abbreviations: On

### Advanced Settings

**Inference Threads:**
- Auto (recommended)
- Manual: 1-8 threads

**Cache Location:**
- Default: `%APPDATA%\OMSAT-C\cache`
- Custom: Select alternative location

**Log Level:**
- Error (minimal logging)
- Warning
- Info (default)
- Debug (verbose, for troubleshooting)

## Troubleshooting

### Application Won't Start

**Symptom:** Nothing happens when clicking OMSAT-C  
**Solutions:**
1. Check if process is already running (Task Manager)
2. Restart computer and try again
3. Check Windows Event Viewer for errors
4. Reinstall application

### "Model Loading" Takes Too Long

**Symptom:** Stuck on LOADING/COMPILING for >15 minutes  
**Solutions:**
1. First launch requires 5-10 minutes - be patient
2. Check Task Manager - python.exe should be using CPU
3. If stuck >20 minutes, restart and try again
4. Clear cache: Delete `%APPDATA%\OMSAT-C\cache`

### Poor Transcription Quality

**Symptom:** Many errors, low confidence scores  
**Solutions:**
1. Check microphone quality and positioning
2. Reduce background noise
3. Speak more clearly and slowly
4. Add custom vocabulary for your specialty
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
2. Increase buffer size in Audio settings
3. Check CPU usage (should be <80%)
4. Try different USB port

### "Python Worker Failed to Start"

**Symptom:** Error about Python process  
**Solutions:**
1. Restart OMSAT-C
2. Check antivirus isn't blocking python.exe
3. Reinstall if problem persists

### Low Confidence for Medical Terms

**Symptom:** Medical words not recognized  
**Solutions:**
1. Add terms to custom vocabulary
2. Ensure RADLEX vocabulary is enabled
3. Speak terms clearly
4. Update to latest version

## Keyboard Shortcuts

### Recording

| Shortcut | Action |
|----------|--------|
| `Ctrl + R` | Start recording |
| `Ctrl + S` | Stop recording |
| `Space` | Toggle record/stop |
| `Esc` | Stop recording; when idle, arms the New Session confirm (press again within 3s to clear) |

### Navigation

| Shortcut | Action |
|----------|--------|
| `Ctrl + N` | New session |
| `Ctrl + O` | Open saved transcript |
| `Ctrl + Shift + S` | Save transcript |
| `Ctrl + C` | Copy selected text |
| `Ctrl + A` | Select all text |
| `Ctrl + F` | Find in transcript |

### Interface

| Shortcut | Action |
|----------|--------|
| `Ctrl + ,` | Open settings |
| `Ctrl + V` | Open vocabulary |
| `Ctrl + H` | Open help |
| `F11` | Toggle fullscreen |
| `Ctrl + =` | Increase font size |
| `Ctrl + -` | Decrease font size |

### Accessibility

| Shortcut | Action |
|----------|--------|
| `Tab` | Navigate between controls |
| `Space` or `Enter` | Activate selected control |
| `Alt + F4` | Close application |

## Tips for Best Results

### Before Your Session

1. ✅ Test microphone audio levels
2. ✅ Minimize background noise
3. ✅ Add specialty vocabulary
4. ✅ Close unnecessary applications
5. ✅ Verify "READY" status

### During Your Session

1. 🎯 Speak at normal conversational pace
2. 🎯 Enunciate medical terms clearly
3. 🎯 Use consistent terminology
4. 🎯 Pause briefly between major sections
5. 🎯 Monitor confidence scores

### After Your Session

1. 📋 Review transcript for errors
2. 📋 Copy and paste into EMR/chart
3. 📋 Save transcript for records
4. 📋 Export vocabulary additions
5. 📋 Close application properly

## Getting Help

### In-Application Help

- **Help Menu:** Click Help → Documentation
- **Tooltips:** Hover over buttons for descriptions
- **Status Messages:** Read status bar messages

### Documentation

- **User Guide:** This document (`docs/USER_GUIDE.md`)
- **Installation:** `docs/INSTALLATION.md`
- **Troubleshooting:** See Troubleshooting section above
- **FAQ:** `docs/FAQ.md` (if available)

### Support

For technical support:
1. Check this user guide
2. Review troubleshooting steps
3. Check logs: `%APPDATA%\OMSAT-C\logs`
4. Contact your IT department
5. File issue with logs attached

## Privacy & Security

### Data Handling

- ✅ All processing occurs locally on your machine
- ✅ No audio sent to cloud services
- ✅ No internet connection required
- ✅ Transcripts stored locally only
- ✅ No telemetry or analytics collected

### HIPAA Considerations

- OMSAT-C processes PHI entirely locally
- No data leaves the workstation
- Suitable for air-gapped clinical environments
- Regular security updates recommended

---

**Version:** 1.0.15  
**Last Updated:** 2026-03-01  
**Document:** docs/USER_GUIDE.md
