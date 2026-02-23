# Phase 4 Plan - Production Hardening & Features

## Phase 3 Status: COMPLETE ✅

### Completed in Phase 3:
1. ✅ **Training Mode** - Word-click selection, delete backend call, vocabulary caching
2. ✅ **Vocabulary System** - User vocab with caching, path resolution, worker notification
3. ✅ **Frontend Cleanup** - Removed verbose logging from audio hooks
4. ✅ **Backend Cleanup** - Removed raw transcription text logging
5. ✅ **IPC Layer** - Added deleteVocabularyTerm API

### Files Modified in Phase 3:
- `TrainingMode.tsx` - Added word selection via span rendering
- `index.ts` - Added 'delete' action + worker notification
- `inference_worker.py` - Cached user_vocab with timestamp check
- `preload/index.ts` - Added deleteVocabularyTerm() API
- `useAudioRecorder.ts` - Removed "Audio Max" and verbose transcription logs
- `useAudioDevices.ts` - Removed verbose device enumeration logs

---

## Phase 4: Production Hardening & Advanced Features

### Task 1: Error Handling & Recovery
**Priority: HIGH**

- [ ] Add global error boundary for React components
- [ ] Implement retry logic for failed transcriptions (3 attempts with backoff)
- [ ] Handle Python worker crashes - auto-restart with state recovery
- [ ] Add user-facing error notifications (toast system)
- [ ] Graceful degradation when model fails to load (show offline mode)

**Files:**
- `ErrorBoundary.tsx` (new)
- `useTranscription.ts` (retry logic)
- `index.ts` (worker health monitoring)
- `appStore.ts` (error state management)

### Task 2: Audio Pipeline Improvements
**Priority: HIGH**

- [ ] Implement proper VAD (Voice Activity Detection) using WebRTC VAD or Silero
- [ ] Add overlap handling between chunks (currently 5s chunks may cut words)
- [ ] Support for longer audio files (current 5s chunks may lose context)
- [ ] Audio preprocessing: noise gate, normalization
- [ ] Configurable chunk duration in settings

**Files:**
- `useAudioRecorder.ts` (VAD integration)
- `inference_worker.py` (context window handling)
- `SettingsPanel.tsx` (chunk duration slider)

### Task 3: Model Management
**Priority: MEDIUM**

- [ ] Download progress indicator for model files
- [ ] Support for multiple model sizes (tiny/base/small)
- [ ] Model switching without restart
- [ ] Disk space check before model download
- [ ] Option to clear model cache

**Files:**
- `ModelManager.ts` (new)
- `SettingsPanel.tsx` (model selection)
- `inference_worker.py` (dynamic model loading)

### Task 4: UI/UX Polish
**Priority: MEDIUM**

- [ ] Add keyboard shortcuts (Space=record, Escape=stop, F2=training mode)
- [ ] Transcription history sidebar
- [ ] Export transcriptions (TXT, JSON, HL7 format)
- [ ] Word-level confidence highlighting (low confidence = yellow/red)
- [ ] Dark/light theme toggle
- [ ] Loading states for all async operations

**Files:**
- `useKeyboardShortcuts.ts` (new)
- `HistoryPanel.tsx` (new)
- `TranscriptionPanel.tsx` (confidence highlighting)
- `theme.ts` (theme system)

### Task 5: Settings & Configuration
**Priority: MEDIUM**

- [ ] Complete SettingsPanel implementation
- [ ] Audio device selection persistence
- [ ] Custom vocabulary import/export
- [ ] Abbreviation customization
- [ ] Auto-save transcriptions setting
- [ ] Confidence threshold setting

**Files:**
- `SettingsPanel.tsx`
- `appStore.ts` (settings persistence)
- `abbreviations.json` (user customization)

### Task 6: Testing & Quality Assurance
**Priority: HIGH**

- [ ] Unit tests for vocabulary system
- [ ] Integration tests for audio pipeline
- [ ] End-to-end tests for recording flow
- [ ] Performance benchmarks (latency < 2s target)
- [ ] Memory leak detection (long recording sessions)

**Files:**
- `*.test.ts` (various)
- `e2e/` folder (Playwright tests)

### Task 7: Packaging & Distribution
**Priority: MEDIUM**

- [ ] Electron builder configuration for Windows/Mac/Linux
- [ ] Auto-updater integration
- [ ] Code signing certificates
- [ ] Installer branding
- [ ] First-run onboarding flow

**Files:**
- `electron-builder.yml`
- `package.json` (build scripts)
- `Onboarding.tsx` (new)

### Task 8: Documentation
**Priority: LOW**

- [ ] User manual (PDF/markdown)
- [ ] Keyboard shortcut reference card
- [ ] Troubleshooting guide
- [ ] API documentation for IPC layer
- [ ] Changelog maintenance

**Files:**
- `docs/` folder
- `README.md` (update)
- `CHANGELOG.md`

---

## Recommended Phase 4 Execution Order

### Sprint 1 (Week 1-2): Stability
1. Error boundaries and crash recovery
2. Retry logic for transcriptions
3. Worker health monitoring
4. Basic toast notification system

### Sprint 2 (Week 3-4): Audio Quality
1. VAD integration
2. Overlap handling
3. Audio preprocessing
4. Chunk duration settings

### Sprint 3 (Week 5-6): UX Polish
1. Keyboard shortcuts
2. Transcription history
3. Export functionality
4. Confidence highlighting

### Sprint 4 (Week 7-8): Production
1. Testing suite
2. Packaging configuration
3. Documentation
4. Release preparation

---

## Current Architecture State

```
┌─────────────────────────────────────────────────────────────┐
│  Frontend (React + Zustand)                                  │
│  ├── Clean hooks (useAudioRecorder, useAudioDevices)        │
│  ├── TrainingMode with word selection                       │
│  └── IPC via electronAPI                                    │
├─────────────────────────────────────────────────────────────┤
│  Electron Main                                               │
│  ├── Vocabulary CRUD operations                             │
│  ├── Python worker management                               │
│  └── File system operations                                 │
├─────────────────────────────────────────────────────────────┤
│  Python Worker                                               │
│  ├── Clean logging (INFO only)                              │
│  ├── Cached vocabulary with mtime checks                    │
│  └── OpenVINO Whisper inference                             │
└─────────────────────────────────────────────────────────────┘
```

## Next Immediate Actions

1. **Create ErrorBoundary component** - Wrap App component for crash recovery
2. **Add retry logic** - Wrap transcription calls with exponential backoff
3. **Implement VAD** - Replace simple RMS threshold with proper voice detection
4. **Add keyboard shortcuts** - Global shortcut registration in main process

---

*Document created: 2026-02-01*
*Phase 3 completed by: Maintainer*
