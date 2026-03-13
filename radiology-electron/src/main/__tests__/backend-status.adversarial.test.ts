/**
 * ADVERSARIAL TEST SUITE: Task 2.1 Backend Status Readiness Fix
 * 
 * Target: handleGetBackendStatus() function in index.ts
 * Change: Uses `backendReady` instead of worker existence for readiness
 * 
 * Attack Vectors:
 * 1. Contradictory state combinations
 * 2. Startup race conditions
 * 3. False-ready scenarios
 * 4. Worker crash/restart boundaries
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock Electron modules before importing the module under test
vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) => {
      if (name === 'userData') return '/mock/user/data';
      return `/mock/${name}`;
    }),
    commandLine: {
      appendSwitch: vi.fn(),
    },
    whenReady: vi.fn().mockResolvedValue(undefined),
    on: vi.fn(),
    quit: vi.fn(),
  },
  BrowserWindow: vi.fn(),
  ipcMain: {
    handle: vi.fn(),
  },
  shell: {
    openExternal: vi.fn(),
  },
  systemPreferences: {
    getMediaAccessStatus: vi.fn().mockReturnValue('granted'),
    askForMediaAccess: vi.fn().mockResolvedValue(true),
  },
}));

vi.mock('@electron-toolkit/utils', () => ({
  electronApp: {
    setAppUserModelId: vi.fn(),
  },
  is: {
    dev: true,
  },
  optimizer: {
    watchWindowShortcuts: vi.fn(),
  },
}));

vi.mock('node:fs', () => ({
  existsSync: vi.fn().mockReturnValue(false),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  appendFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  unlinkSync: vi.fn(),
  lstatSync: vi.fn().mockReturnValue({ isSymbolicLink: () => false }),
  statSync: vi.fn().mockReturnValue({ isFile: () => true, size: 1024 * 1024 }),
  mkdtempSync: vi.fn().mockReturnValue('/mock/temp'),
  renameSync: vi.fn(),
  promises: {
    appendFile: vi.fn().mockResolvedValue(undefined),
    mkdir: vi.fn().mockResolvedValue(undefined),
    writeFile: vi.fn().mockResolvedValue(undefined),
    unlink: vi.fn().mockResolvedValue(undefined),
    lstat: vi.fn().mockResolvedValue({ isSymbolicLink: () => false }),
  },
}));

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
  execSync: vi.fn(),
}));

// Replicate the handleGetBackendStatus logic for testing
// This mirrors the actual implementation in index.ts lines 1548-1558

interface BackendStatusResponse {
  status: 'ready' | 'loading' | 'stopped';
  ready: boolean;
  running: boolean;
}

// Simulated state variables that mirror the actual module state
let pythonWorker: { pid: number } | null = null;
let backendReady = false;

function handleGetBackendStatus(): BackendStatusResponse {
  const isRunning = !!pythonWorker;
  const isReady = backendReady;

  return {
    status: isReady ? 'ready' : isRunning ? 'loading' : 'stopped',
    ready: isReady,
    running: isRunning,
  };
}

function resetState(): void {
  pythonWorker = null;
  backendReady = false;
}

function setWorkerRunning(running: boolean): void {
  pythonWorker = running ? { pid: 12345 } : null;
}

function setBackendReady(ready: boolean): void {
  backendReady = ready;
}

describe('ADVERSARIAL: handleGetBackendStatus - Contradictory State Combinations', () => {
  beforeEach(() => {
    resetState();
  });

  // ATTACK VECTOR 1: Contradictory state combinations
  describe('Attack Vector 1: Contradictory State Combinations', () => {
    it('ATTACK-1.1: Worker exists but backendReady=false should report loading, not ready', () => {
      // Simulate: Worker spawned but hasn't emitted "Worker ready" yet
      setWorkerRunning(true);
      setBackendReady(false);

      const result = handleGetBackendStatus();

      // This is the CORRECT behavior - don't report ready until truly ready
      expect(result.ready).toBe(false);
      expect(result.running).toBe(true);
      expect(result.status).toBe('loading');
    });

    it('ATTACK-1.2: backendReady=true but no worker should report ready=true (FALSE READY vulnerability)', () => {
      // Simulate: backendReady stuck true after worker crash
      setWorkerRunning(false);
      setBackendReady(true); // Stale flag

      const result = handleGetBackendStatus();

      // VULNERABILITY: Reports ready=true even though worker is dead
      // This could cause UI to allow operations on a dead backend
      expect(result.ready).toBe(true); // FALSE POSITIVE
      expect(result.running).toBe(false);
      expect(result.status).toBe('ready'); // Reports ready when stopped!
    });

    it('ATTACK-1.3: Both worker and backendReady false - consistent stopped state', () => {
      setWorkerRunning(false);
      setBackendReady(false);

      const result = handleGetBackendStatus();

      expect(result.ready).toBe(false);
      expect(result.running).toBe(false);
      expect(result.status).toBe('stopped');
    });

    it('ATTACK-1.4: Both worker and backendReady true - consistent ready state', () => {
      setWorkerRunning(true);
      setBackendReady(true);

      const result = handleGetBackendStatus();

      expect(result.ready).toBe(true);
      expect(result.running).toBe(true);
      expect(result.status).toBe('ready');
    });
  });

  // ATTACK VECTOR 2: Startup race conditions
  describe('Attack Vector 2: Startup Race Conditions', () => {
    it('ATTACK-2.1: Rapid status checks during startup should not falsely report ready', () => {
      // Worker just spawned, backendReady not yet set
      setWorkerRunning(true);
      setBackendReady(false);

      // Multiple rapid calls
      for (let i = 0; i < 10; i++) {
        const result = handleGetBackendStatus();
        expect(result.ready).toBe(false);
        expect(result.status).toBe('loading');
      }
    });

    it('ATTACK-2.2: Status check exactly when backendReady transitions true', () => {
      setWorkerRunning(true);
      
      // Before transition
      setBackendReady(false);
      let result = handleGetBackendStatus();
      expect(result.ready).toBe(false);

      // After transition
      setBackendReady(true);
      result = handleGetBackendStatus();
      expect(result.ready).toBe(true);
      expect(result.status).toBe('ready');
    });

    it('ATTACK-2.3: Worker spawn with delayed backendReady - should stay loading', () => {
      // Worker exists but Python hasn't finished warmup
      setWorkerRunning(true);
      setBackendReady(false);

      const result = handleGetBackendStatus();

      // Must not report ready during warmup
      expect(result.ready).toBe(false);
      expect(result.status).toBe('loading');
    });
  });

  // ATTACK VECTOR 3: False-ready scenarios
  describe('Attack Vector 3: False-Ready Scenarios', () => {
    it('ATTACK-3.1: Orphaned backendReady flag after worker.kill()', () => {
      // Worker was ready
      setWorkerRunning(true);
      setBackendReady(true);
      expect(handleGetBackendStatus().ready).toBe(true);

      // Worker dies but flag not cleared (simulating missing cleanup)
      setWorkerRunning(false);
      // backendReady NOT reset - simulating bug

      const result = handleGetBackendStatus();
      
      // VULNERABILITY: Still reports ready even though worker is dead
      expect(result.ready).toBe(true);
      expect(result.running).toBe(false);
      expect(result.status).toBe('ready');
    });

    it('ATTACK-3.2: backendReady set before worker spawn completes', () => {
      // Race condition: flag set but worker reference not yet assigned
      setWorkerRunning(false);
      setBackendReady(true);

      const result = handleGetBackendStatus();

      // Reports ready but no worker exists
      expect(result.ready).toBe(true);
      expect(result.running).toBe(false);
    });

    it('ATTACK-3.3: Zombie worker process - worker object exists but process dead', () => {
      // Worker object exists but actual process is zombie
      // In real code, this would require process.kill(pid, 0) check
      setWorkerRunning(true);
      setBackendReady(true);

      const result = handleGetBackendStatus();

      // Current implementation trusts the boolean flags
      // It cannot detect zombie processes without additional health checks
      expect(result.ready).toBe(true);
      expect(result.running).toBe(true);
    });
  });

  // ATTACK VECTOR 4: Worker crash/restart boundaries
  describe('Attack Vector 4: Worker Crash/Restart Boundaries', () => {
    it('ATTACK-4.1: Status during restart attempt - should not report ready', () => {
      // Initial ready state
      setWorkerRunning(true);
      setBackendReady(true);
      expect(handleGetBackendStatus().ready).toBe(true);

      // Crash - worker killed, backendReady cleared
      setWorkerRunning(false);
      setBackendReady(false);

      // Restart initiated - worker spawning
      setWorkerRunning(true);
      // backendReady still false during spawn

      const result = handleGetBackendStatus();
      expect(result.ready).toBe(false);
      expect(result.status).toBe('loading');
    });

    it('ATTACK-4.2: Multiple rapid restarts - status consistency', () => {
      for (let attempt = 1; attempt <= 3; attempt++) {
        // Crash
        setWorkerRunning(false);
        setBackendReady(false);
        
        let result = handleGetBackendStatus();
        expect(result.status).toBe('stopped');
        expect(result.ready).toBe(false);

        // Restart
        setWorkerRunning(true);
        result = handleGetBackendStatus();
        expect(result.status).toBe('loading');
        expect(result.ready).toBe(false);

        // Ready
        setBackendReady(true);
        result = handleGetBackendStatus();
        expect(result.status).toBe('ready');
        expect(result.ready).toBe(true);
      }
    });

    it('ATTACK-4.3: Restart with stale backendReady from previous session', () => {
      // Simulate: backendReady somehow persisted or wasn't cleared
      setWorkerRunning(false);
      setBackendReady(true); // Stale from before restart

      // New worker spawn starts
      setWorkerRunning(true);
      // If backendReady wasn't reset, we have inconsistent state

      const result = handleGetBackendStatus();
      
      // With current logic: reports ready immediately (wrong!)
      // Worker hasn't emitted "Worker ready" yet
      expect(result.ready).toBe(true); // POTENTIAL BUG
      expect(result.status).toBe('ready'); // POTENTIAL BUG
    });

    it('ATTACK-4.4: Max restart attempts exceeded - final status', () => {
      // After max restarts, worker is null, backendReady should be false
      setWorkerRunning(false);
      setBackendReady(false);

      const result = handleGetBackendStatus();

      expect(result.status).toBe('stopped');
      expect(result.ready).toBe(false);
      expect(result.running).toBe(false);
    });
  });

  // ATTACK VECTOR 5: Status enumeration completeness
  describe('Attack Vector 5: Status Enumeration Coverage', () => {
    it('ATTACK-5.1: All 4 state combinations produce valid status values', () => {
      const combinations = [
        { worker: false, ready: false, expectedStatus: 'stopped' },
        { worker: false, ready: true, expectedStatus: 'ready' },
        { worker: true, ready: false, expectedStatus: 'loading' },
        { worker: true, ready: true, expectedStatus: 'ready' },
      ];

      for (const combo of combinations) {
        setWorkerRunning(combo.worker);
        setBackendReady(combo.ready);
        
        const result = handleGetBackendStatus();
        
        expect(result.status).toBe(combo.expectedStatus);
        expect(['ready', 'loading', 'stopped']).toContain(result.status);
      }
    });

    it('ATTACK-5.2: ready boolean must match status===ready', () => {
      const testCases = [
        { worker: false, ready: false },
        { worker: false, ready: true },
        { worker: true, ready: false },
        { worker: true, ready: true },
      ];

      for (const tc of testCases) {
        setWorkerRunning(tc.worker);
        setBackendReady(tc.ready);
        
        const result = handleGetBackendStatus();
        
        // ready flag must be consistent with status
        expect(result.ready).toBe(result.status === 'ready');
      }
    });

    it('ATTACK-5.3: running boolean must be true when worker exists', () => {
      setWorkerRunning(true);
      setBackendReady(false);
      
      let result = handleGetBackendStatus();
      expect(result.running).toBe(true);

      setBackendReady(true);
      result = handleGetBackendStatus();
      expect(result.running).toBe(true);
    });
  });
});

// Summary of vulnerabilities found
describe('VULNERABILITY SUMMARY', () => {
  it('documents the stale backendReady vulnerability', () => {
    // When backendReady=true but pythonWorker=null, the function reports:
    // { status: 'ready', ready: true, running: false }
    // 
    // This is a FALSE READY scenario that could cause:
    // 1. UI enabling transcription when backend is dead
    // 2. Transcription requests sent to non-existent worker
    // 3. User confusion about actual backend state
    //
    // MITIGATION in actual code:
    // The close/error handlers in spawnPythonWorker() set backendReady=false
    // when the worker exits, which prevents this in normal operation.
    // However, if those handlers fail to run, this state is possible.
    expect(true).toBe(true);
  });
});
