# Medical Voice Transcription Application - Phase 4 Implementation Guide

**Project:** Radiology Transcriber  
**Phase:** 4 (Optimization, PACS Integration & Distribution)  
**Prerequisite:** Phase 3 complete  
**Date:** January 31, 2026  
**Target:** Smaller LLM implementation

---

## Executive Summary

Phase 3 completed the UI, VAD audio pipeline, and vocabulary system. Phase 4 focuses on making the application **deployable** and **interoperable** with hospital systems (PACS/RIS).

This phase addresses three critical areas:
1. **PACS Integration:** Adding "Type Mode" (keystroke simulation) for PACS systems that disable clipboard pasting (common in Citrix/Epic environments).
2. **Accuracy Optimization:** Enabling Beam Search decoding with a language model (KenLM) for complex anatomical phrases.
3. **Distribution:** Packaging the application (MSI/NSIS installer) with the bundled Python environment and models.

---

## Task 1: PACS Keystroke Simulation ("Type Mode")

**Problem:** Many PACS (Picture Archiving and Communication Systems) run inside Citrix or VMWare Horizon, which often block clipboard sharing for security. Radiologists cannot "paste" text.
**Solution:** Simulate keyboard input to "type" the transcript into the active window.

### Step 1.1: Add `enigo` Dependency
Add to `src-tauri/Cargo.toml`:
```toml
[dependencies]
enigo = "0.2" # Cross-platform input simulation
```

### Step 1.2: Implement `type_text` Command
In `src-tauri/src/commands.rs`, add:
```rust
use enigo::{Enigo, KeyboardControllable};

#[tauri::command]
pub fn type_text_to_active_window(text: String) -> Result<(), String> {
    let mut enigo = Enigo::new();
    // Small delay to allow window focus switch if needed
    std::thread::sleep(std::time::Duration::from_millis(100));
    
    // Type sequence
    enigo.key_sequence(&text);
    Ok(())
}
```

### Step 1.3: Update Frontend
In `src/components/ControlBar.tsx`:
- Add a "Transfer" button (distinct from Copy).
- When clicked, call `invoke('type_text_to_active_window', { text: transcript })`.
- Add a tooltip: "Use this if Paste is blocked by your PACS".

---

## Task 2: Beam Search & Language Model

**Problem:** "Greedy" decoding is fast but makes grammatical errors (e.g., "pleural a fusion" instead of "pleural effusion").
**Solution:** Integrate KenLM 6-gram language model.

### Step 2.1: Verify `pyctcdecode`
Ensure `python/requirements.txt` includes `pyctcdecode>=0.5.0` and `https://github.com/kpu/kenlm/archive/master.zip` (building KenLM requires C++ build tools, which can be tricky on Windows. We may need a pre-built wheel).

### Step 2.2: Download/Build Medical N-gram Model
We need a `radiology-6gram.bin` (or `.arpa`) file.
- **Action:** Create a script `scripts/download_lm.py` to fetch a specialized open-source medical LM or instruction to build one from the `prepare_lm_data.py` corpus.

### Step 2.3: Activate in Python Worker
In `python/inference_worker.py`:
- `load_decoder()` is already implemented but needs the actual `.bin` file to work.
- Ensure `transcribe()` uses `_decoder.decode()` when `decoding_mode="beam_search"`.

---

## Task 3: Application Logging

**Problem:** If the app crashes on a doctor's station, we have no logs.
**Solution:** File-based logging rotation.

### Step 3.1: Add `log4rs`
In `src-tauri/Cargo.toml`:
```toml
log4rs = "1.2"
```

### Step 3.2: Configure Logging
In `src-tauri/src/main.rs`, initialize `log4rs` to write to `AppLocalData/logs/app.log`.
Redirect Python `stderr` to this log file in `inference/worker.rs`.

---

## Task 4: Packaging & Distribution

**Problem:** Users currently run `npm run tauri:dev`. We need a `.msi` or `.exe`.

### Step 4.1: Bundle Python
We cannot ask radiologists to "install Python". We must bundle a standalone Python environment.
- **Option A:** Use `pyinstaller` to compile `inference_worker.py` into a single `.exe`.
- **Option B:** Bundle a local Python runtime (e.g., `python-3.11-embed-amd64.zip`) inside the Tauri sidecar.

**Recommendation (Option B):**
1. Download Python Embeddable Package.
2. Install pip/dependencies into it.
3. Place in `src-tauri/bin/python-runtime/`.
4. Update `tauri.conf.json` -> `bundle` -> `resources` to include this folder.
5. Update `inference/worker.rs` to find Python relative to the executable.

### Step 4.2: Bundle Model
Ensure `data/models/medasr-openvino` is included in `tauri.conf.json` resources.

### Step 4.3: Build
Run `npm run tauri:build`.

---

## Summary Checklist for Phase 4

- [ ] **Type Mode:** `enigo` integration for PACS compatibility.
- [ ] **Beam Search:** KenLM integration for higher accuracy.
- [ ] **Logging:** `log4rs` file logging.
- [ ] **Distribution:** Standalone installer with bundled Python + Model.

**End of Phase 4 Guide**
