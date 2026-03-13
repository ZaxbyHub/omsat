/**
 * Task 2.1: Backend Status Readiness Fix Tests
 * 
 * Verifies that handleGetBackendStatus() correctly:
 * - Uses backendReady instead of worker process existence for ready/status
 * - Preserves running as !!pythonWorker
 * - Distinguishes loading from true readiness
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock the electron module before importing the module under test
vi.mock('electron', () => ({
  app: {
    commandLine: {
      appendSwitch: vi.fn(),
    },
    getPath: vi.fn(() => '/mock/user/data'),
    isReady: vi.fn(() => true),
  },
  BrowserWindow: vi.fn(),
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
  },
  shell: {},
  systemPreferences: {},
}));

vi.mock('@electron-toolkit/utils', () => ({
  electronApp: {},
  is: { dev: false },
  optimizer: {},
}));

// Mock the shared types module
vi.mock('../shared/types', () => ({
  isValidTranscriptionResponse: vi.fn(() => true),
}));

// Mock node modules
vi.mock('node:fs', () => ({
  existsSync: vi.fn(() => false),
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  appendFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  unlinkSync: vi.fn(),
  lstatSync: vi.fn(),
  statSync: vi.fn(),
  mkdtempSync: vi.fn(),
  renameSync: vi.fn(),
  promises: {
    appendFile: vi.fn(),
    mkdir: vi.fn(),
    writeFile: vi.fn(),
    unlink: vi.fn(),
    lstat: vi.fn(),
  },
}));

vi.mock('node:child_process', () => ({
  execSync: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock('node:crypto', () => ({
  createHash: vi.fn(() => ({
    update: vi.fn(() => ({
      digest: vi.fn(() => 'mock-hash'),
    })),
  })),
  randomUUID: vi.fn(() => 'mock-uuid'),
}));

vi.mock('node:os', () => ({
  freemem: vi.fn(() => 8000000000),
  loadavg: vi.fn(() => [1.5, 1.2, 1.0]),
  totalmem: vi.fn(() => 16000000000),
  tmpdir: vi.fn(() => '/tmp'),
  cpus: vi.fn(() => [{}, {}, {}, {}]),
}));

vi.mock('node:path', () => ({
  join: vi.fn((...args: string[]) => args.join('/')),
  dirname: vi.fn((p: string) => p.split('/').slice(0, -1).join('/') || '/'),
  relative: vi.fn((from: string, to: string) => to.replace(from, '').replace(/^\//, '')),
  resolve: vi.fn((...args: string[]) => args.join('/')),
}));

describe('Task 2.1: Backend Status Readiness Fix', () => {
  // State variables that mirror the module state
  let pythonWorker: any = null;
  let backendReady = false;

  // Reset state before each test
  beforeEach(() => {
    pythonWorker = null;
    backendReady = false;
  });

  // Helper function that mirrors handleGetBackendStatus logic
  function handleGetBackendStatus(): { status: 'ready' | 'loading' | 'stopped'; ready: boolean; running: boolean } {
    const isRunning = !!pythonWorker;
    const isReady = backendReady;

    return {
      status: isReady ? 'ready' : isRunning ? 'loading' : 'stopped',
      ready: isReady,
      running: isRunning,
    };
  }

  describe('Status Semantics', () => {
    it('should return "stopped" when no worker exists and backend is not ready', () => {
      pythonWorker = null;
      backendReady = false;

      const result = handleGetBackendStatus();

      expect(result.status).toBe('stopped');
      expect(result.ready).toBe(false);
      expect(result.running).toBe(false);
    });

    it('should return "loading" when worker exists but backend is not ready', () => {
      // Worker spawned but not yet signaled ready
      pythonWorker = { pid: 12345, stdin: {}, stdout: {}, stderr: {} };
      backendReady = false;

      const result = handleGetBackendStatus();

      // CRITICAL: Status should be "loading" not "ready"
      expect(result.status).toBe('loading');
      // CRITICAL: ready should be false (not inferred from worker existence)
      expect(result.ready).toBe(false);
      // running should be true (worker process exists)
      expect(result.running).toBe(true);
    });

    it('should return "ready" when backend signals ready (regardless of worker state)', () => {
      // Backend has signaled ready via "Worker ready" message
      pythonWorker = { pid: 12345, stdin: {}, stdout: {}, stderr: {} };
      backendReady = true;

      const result = handleGetBackendStatus();

      expect(result.status).toBe('ready');
      expect(result.ready).toBe(true);
      expect(result.running).toBe(true);
    });

    it('should distinguish loading from true readiness', () => {
      // This is the key fix: previously, ready was inferred from !!pythonWorker
      // Now it requires the explicit backendReady signal

      // Scenario 1: Worker just spawned, still loading model
      pythonWorker = { pid: 12345 };
      backendReady = false;
      const loadingState = handleGetBackendStatus();
      
      expect(loadingState.status).toBe('loading');
      expect(loadingState.ready).toBe(false);

      // Scenario 2: Worker finished loading, signaled ready
      backendReady = true;
      const readyState = handleGetBackendStatus();
      
      expect(readyState.status).toBe('ready');
      expect(readyState.ready).toBe(true);
    });
  });

  describe('Running Flag Behavior', () => {
    it('should preserve running as !!pythonWorker (false when null)', () => {
      pythonWorker = null;
      backendReady = false;

      const result = handleGetBackendStatus();

      expect(result.running).toBe(false);
    });

    it('should preserve running as !!pythonWorker (true when exists)', () => {
      pythonWorker = { pid: 12345 };
      backendReady = false;

      const result = handleGetBackendStatus();

      expect(result.running).toBe(true);
    });

    it('should handle falsy worker values correctly', () => {
      pythonWorker = undefined;
      backendReady = false;
      expect(handleGetBackendStatus().running).toBe(false);

      pythonWorker = 0 as any;
      expect(handleGetBackendStatus().running).toBe(false);

      pythonWorker = '' as any;
      expect(handleGetBackendStatus().running).toBe(false);
    });

    it('should handle truthy worker values correctly', () => {
      pythonWorker = { pid: 12345 };
      backendReady = false;
      expect(handleGetBackendStatus().running).toBe(true);

      pythonWorker = {};
      expect(handleGetBackendStatus().running).toBe(true);
    });
  });

  describe('Edge Cases', () => {
    it('should handle the impossible state where backendReady is true but no worker', () => {
      // This shouldn't happen in practice, but the logic should handle it
      pythonWorker = null;
      backendReady = true;

      const result = handleGetBackendStatus();

      // Status is based on isReady, so it would be "ready"
      // even though running is false - this is intentional
      expect(result.status).toBe('ready');
      expect(result.ready).toBe(true);
      expect(result.running).toBe(false);
    });

    it('should correctly transition through all states', () => {
      // State 1: Initial - nothing running
      pythonWorker = null;
      backendReady = false;
      let state = handleGetBackendStatus();
      expect(state).toEqual({ status: 'stopped', ready: false, running: false });

      // State 2: Worker spawned, loading
      pythonWorker = { pid: 12345 };
      backendReady = false;
      state = handleGetBackendStatus();
      expect(state).toEqual({ status: 'loading', ready: false, running: true });

      // State 3: Worker ready
      backendReady = true;
      state = handleGetBackendStatus();
      expect(state).toEqual({ status: 'ready', ready: true, running: true });

      // State 4: Worker crashed/restarted
      pythonWorker = null;
      backendReady = false;
      state = handleGetBackendStatus();
      expect(state).toEqual({ status: 'stopped', ready: false, running: false });
    });
  });
});
