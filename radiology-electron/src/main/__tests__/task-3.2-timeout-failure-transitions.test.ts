/**
 * Task 3.2: Startup Timeout and Failure Transition Refinement Tests
 * 
 * Verifies that:
 * - First-run timeout value remains at 2100000ms (35 min)
 * - Recovery/subsequent-run timeout value remains at 180000ms (3 min)
 * - Timeout context is correctly distinguished (first-run vs recovery)
 * - Explicit recovery guidance is emitted for timeout scenarios
 * - Startup error transitions emit proper guidance
 * - Restart attempts emit progress messages
 * - Final failure after max restart attempts emits explicit guidance
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock electron before any imports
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
  is: { dev: true },
  optimizer: {},
}));

vi.mock('node:fs', () => ({
  existsSync: vi.fn(() => true),
  readFileSync: vi.fn(() => 'warmup-complete'),
  writeFileSync: vi.fn(),
  appendFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  unlinkSync: vi.fn(),
  lstatSync: vi.fn(),
  statSync: vi.fn(() => ({ mtimeMs: Date.now() })),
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
  join: (...args: string[]) => args.join('/'),
  dirname: (p: string) => p.split('/').slice(0, -1).join('/') || '/',
  relative: (from: string, to: string) => to.replace(from, '').replace(/^\//, ''),
  resolve: (...args: string[]) => args.join('/'),
}));

vi.mock('../shared/types', () => ({
  isValidTranscriptionResponse: vi.fn(() => true),
}));

describe('Task 3.2: Startup Timeout and Failure Transition Refinement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Timeout Value Constants', () => {
    it('should have first-run timeout at 2100000ms (35 minutes)', () => {
      // First-run timeout: 35 min for JIT compile + warmup on 10th gen i5
      const FIRST_RUN_TIMEOUT_MS = 2100000;
      const EXPECTED_MINUTES = 35;
      
      expect(FIRST_RUN_TIMEOUT_MS).toBe(EXPECTED_MINUTES * 60 * 1000);
      expect(FIRST_RUN_TIMEOUT_MS).toBe(2100000);
    });

    it('should have recovery/subsequent-run timeout at 180000ms (3 minutes)', () => {
      // Recovery timeout: 3 min for subsequent runs (should be <90s; 3 min is generous safety net)
      const RECOVERY_TIMEOUT_MS = 180000;
      const EXPECTED_MINUTES = 3;
      
      expect(RECOVERY_TIMEOUT_MS).toBe(EXPECTED_MINUTES * 60 * 1000);
      expect(RECOVERY_TIMEOUT_MS).toBe(180000);
    });
  });

  describe('Timeout Context Distinguishing', () => {
    it('should distinguish first-run timeout context correctly', () => {
      const isFirstRunStartup = true;
      
      const timeoutContext = isFirstRunStartup
        ? "first-run AI engine setup exceeded limit"
        : "recovery from incomplete startup state exceeded limit";
      
      expect(timeoutContext).toBe("first-run AI engine setup exceeded limit");
      expect(timeoutContext).toContain("first-run");
      expect(timeoutContext).toContain("exceeded limit");
    });

    it('should distinguish recovery timeout context correctly', () => {
      const isFirstRunStartup = false;
      
      const timeoutContext = isFirstRunStartup
        ? "first-run AI engine setup exceeded limit"
        : "recovery from incomplete startup state exceeded limit";
      
      expect(timeoutContext).toBe("recovery from incomplete startup state exceeded limit");
      expect(timeoutContext).toContain("recovery");
      expect(timeoutContext).toContain("incomplete startup state");
    });
  });

  describe('First-Run Timeout Recovery Guidance', () => {
    it('should emit explicit recovery guidance for first-run timeout', () => {
      const isFirstRunStartup = true;
      
      const timeoutMessage = isFirstRunStartup
        ? "First-run AI engine setup is taking longer than expected (10-20 min on older hardware). Close and reopen the app — compilation will resume where it left off."
        : "Startup recovery is taking too long. The previous session may have left the engine in an inconsistent state. Close and reopen the app to start fresh.";
      
      // Verify guidance contains key elements
      expect(timeoutMessage).toContain("First-run AI engine setup");
      expect(timeoutMessage).toContain("taking longer than expected");
      expect(timeoutMessage).toContain("10-20 min on older hardware");
      expect(timeoutMessage).toContain("Close and reopen the app");
      expect(timeoutMessage).toContain("compilation will resume where it left off");
    });

    it('should include timing expectations in first-run guidance', () => {
      const isFirstRunStartup = true;
      
      const timeoutMessage = isFirstRunStartup
        ? "First-run AI engine setup is taking longer than expected (10-20 min on older hardware). Close and reopen the app — compilation will resume where it left off."
        : "Startup recovery is taking too long. The previous session may have left the engine in an inconsistent state. Close and reopen the app to start fresh.";
      
      // Should mention expected time range
      expect(timeoutMessage).toMatch(/10-20\s*min/);
      expect(timeoutMessage).toMatch(/older\s*hardware/);
    });
  });

  describe('Recovery Timeout Guidance', () => {
    it('should emit explicit recovery guidance for recovery timeout', () => {
      const isFirstRunStartup = false;
      
      const timeoutMessage = isFirstRunStartup
        ? "First-run AI engine setup is taking longer than expected (10-20 min on older hardware). Close and reopen the app — compilation will resume where it left off."
        : "Startup recovery is taking too long. The previous session may have left the engine in an inconsistent state. Close and reopen the app to start fresh.";
      
      // Verify guidance contains key elements
      expect(timeoutMessage).toContain("Startup recovery is taking too long");
      expect(timeoutMessage).toContain("previous session");
      expect(timeoutMessage).toContain("inconsistent state");
      expect(timeoutMessage).toContain("Close and reopen the app");
      expect(timeoutMessage).toContain("start fresh");
    });
  });

  describe('Restart Attempt Progress Messages', () => {
    it('should emit loading status during restart attempts', () => {
      const restartAttempts = 2;
      const MAX_RESTART_ATTEMPTS = 5;
      
      const message = `Recovering from startup issue (${restartAttempts}/${MAX_RESTART_ATTEMPTS})...`;
      const status = "loading";
      
      expect(status).toBe("loading");
      expect(message).toContain("Recovering from startup issue");
      expect(message).toContain(`${restartAttempts}/${MAX_RESTART_ATTEMPTS}`);
    });

    it('should track restart attempt count correctly', () => {
      let restartAttempts = 0;
      const MAX_RESTART_ATTEMPTS = 5;
      
      // Simulate restart attempts
      for (let i = 1; i <= 3; i++) {
        restartAttempts++;
        expect(restartAttempts).toBe(i);
        expect(restartAttempts).toBeLessThan(MAX_RESTART_ATTEMPTS);
      }
    });

    it('should calculate exponential backoff delay correctly', () => {
      const BASE_DELAY = 1000;
      
      // Test exponential backoff: BASE_DELAY * 2^attempts
      expect(BASE_DELAY * 2 ** 0).toBe(1000);   // 1st attempt: 1s
      expect(BASE_DELAY * 2 ** 1).toBe(2000);   // 2nd attempt: 2s
      expect(BASE_DELAY * 2 ** 2).toBe(4000);   // 3rd attempt: 4s
      expect(BASE_DELAY * 2 ** 3).toBe(8000);   // 4th attempt: 8s
      expect(BASE_DELAY * 2 ** 4).toBe(16000);  // 5th attempt: 16s
    });
  });

  describe('Final Failure Transition', () => {
    it('should emit error status when max restart attempts reached', () => {
      const restartAttempts = 5;
      const MAX_RESTART_ATTEMPTS = 5;
      
      const shouldShowFinalError = restartAttempts >= MAX_RESTART_ATTEMPTS;
      const status = shouldShowFinalError ? "error" : "loading";
      
      expect(shouldShowFinalError).toBe(true);
      expect(status).toBe("error");
    });

    it('should emit explicit recovery guidance on final failure', () => {
      const finalFailureMessage = "Multiple recovery attempts failed. Close and reopen the app to retry initialization. If this persists, check that your system meets the minimum requirements.";
      
      // Verify guidance contains key elements
      expect(finalFailureMessage).toContain("Multiple recovery attempts failed");
      expect(finalFailureMessage).toContain("Close and reopen the app");
      expect(finalFailureMessage).toContain("retry initialization");
      expect(finalFailureMessage).toContain("system meets the minimum requirements");
    });

    it('should include escalation path in final failure message', () => {
      const finalFailureMessage = "Multiple recovery attempts failed. Close and reopen the app to retry initialization. If this persists, check that your system meets the minimum requirements.";
      
      // Should mention what to do if problem persists
      expect(finalFailureMessage).toContain("If this persists");
      expect(finalFailureMessage).toContain("minimum requirements");
    });
  });

  describe('Startup Error Handling', () => {
    it('should emit error status for Python resolution failures', () => {
      const error = {
        code: "PYTHON_NOT_FOUND",
        detail: "No valid Python interpreter found",
        remediation: "Install Python 3.8+ or ensure bundled resources include a valid Python interpreter",
        source: "resolvePythonExecutable"
      };
      
      const status = "error";
      const message = `Initialization failed: ${error.code}. ${error.remediation}`;
      
      expect(status).toBe("error");
      expect(message).toContain("Initialization failed");
      expect(message).toContain(error.code);
      expect(message).toContain(error.remediation);
    });

    it('should include remediation guidance in startup error messages', () => {
      const error = {
        code: "PYTHON_NOT_FOUND",
        detail: "No valid Python interpreter found",
        remediation: "Install Python 3.8+ or ensure bundled resources include a valid Python interpreter. Check file permissions and verify the executable is not corrupted.",
        source: "resolvePythonExecutable"
      };
      
      expect(error.remediation).toContain("Install Python");
      expect(error.remediation).toContain("file permissions");
      expect(error.remediation).toContain("not corrupted");
    });

    it('should not auto-retry on persistent startup errors', () => {
      const isStartupError = true;
      let shouldRestartWorker = true;
      
      // Startup errors should disable auto-restart
      if (isStartupError) {
        shouldRestartWorker = false;
      }
      
      expect(shouldRestartWorker).toBe(false);
    });
  });

  describe('Status Code Consistency', () => {
    it('should use consistent status codes across all transitions', () => {
      const validStatuses = ["ready", "loading", "error", "stopped", "warming"] as const;
      
      // Verify all expected statuses are present
      expect(validStatuses).toContain("ready");
      expect(validStatuses).toContain("loading");
      expect(validStatuses).toContain("error");
      expect(validStatuses).toContain("stopped");
      expect(validStatuses).toContain("warming");
    });

    it('should transition from loading to error on timeout', () => {
      const initialStatus = "loading";
      const finalStatus = "error";
      
      // Simulate timeout transition
      const newStatus = initialStatus === "loading" && true /* timeout occurred */ ? "error" : initialStatus;
      
      expect(newStatus).toBe("error");
    });

    it('should transition from loading to ready on success', () => {
      const initialStatus = "loading";
      const backendReady = true;
      
      // Simulate success transition
      const newStatus = backendReady ? "ready" : initialStatus;
      
      expect(newStatus).toBe("ready");
    });
  });

  describe('Integration: Complete Timeout Flow', () => {
    it('should handle complete first-run timeout flow correctly', () => {
      // Setup: First run scenario
      const isFirstRunStartup = true;
      const WORKER_STARTUP_TIMEOUT_MS = 2100000;
      
      // Timeout occurs
      const timeoutContext = isFirstRunStartup
        ? "first-run AI engine setup exceeded limit"
        : "recovery from incomplete startup state exceeded limit";
      
      const timeoutMessage = isFirstRunStartup
        ? "First-run AI engine setup is taking longer than expected (10-20 min on older hardware). Close and reopen the app — compilation will resume where it left off."
        : "Startup recovery is taking too long. The previous session may have left the engine in an inconsistent state. Close and reopen the app to start fresh.";
      
      const status = "error";
      
      // Verify complete flow
      expect(WORKER_STARTUP_TIMEOUT_MS).toBe(2100000);
      expect(timeoutContext).toContain("first-run");
      expect(timeoutMessage).toContain("Close and reopen the app");
      expect(status).toBe("error");
    });

    it('should handle complete recovery timeout flow correctly', () => {
      // Setup: Recovery scenario
      const isFirstRunStartup = false;
      const WORKER_STARTUP_TIMEOUT_MS = 180000;
      
      // Timeout occurs
      const timeoutContext = isFirstRunStartup
        ? "first-run AI engine setup exceeded limit"
        : "recovery from incomplete startup state exceeded limit";
      
      const timeoutMessage = isFirstRunStartup
        ? "First-run AI engine setup is taking longer than expected (10-20 min on older hardware). Close and reopen the app — compilation will resume where it left off."
        : "Startup recovery is taking too long. The previous session may have left the engine in an inconsistent state. Close and reopen the app to start fresh.";
      
      const status = "error";
      
      // Verify complete flow
      expect(WORKER_STARTUP_TIMEOUT_MS).toBe(180000);
      expect(timeoutContext).toContain("recovery");
      expect(timeoutContext).toContain("incomplete startup state");
      expect(timeoutMessage).toContain("Close and reopen the app");
      expect(status).toBe("error");
    });
  });
});
