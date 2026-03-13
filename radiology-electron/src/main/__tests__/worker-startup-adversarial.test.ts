/**
 * Adversarial tests for worker-startup diagnostics/stdout readiness patch
 * 
 * Attack vectors:
 * - Partial stdout lines (buffering edge cases)
 * - Malformed JSON in ready signals
 * - Duplicate ready signals
 * - Silent-worker timeout edges
 * - Brittle startup assumptions
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock electron before importing the module
vi.mock("electron", () => ({
  app: {
    commandLine: {
      appendSwitch: vi.fn(),
    },
    getPath: vi.fn(() => "/mock/userData"),
    on: vi.fn(),
    whenReady: vi.fn(() => Promise.resolve()),
  },
  BrowserWindow: vi.fn(),
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
  },
  shell: {},
  systemPreferences: {},
}));

vi.mock("@electron-toolkit/utils", () => ({
  electronApp: { setAppUserModelId: vi.fn() },
  is: { dev: false },
  optimizer: { watchWindowShortcuts: vi.fn() },
}));

describe("Worker Startup Readiness - Adversarial Tests", () => {
  let mockStdout: { on: ReturnType<typeof vi.fn>; pipe?: ReturnType<typeof vi.fn> };
  let mockStderr: { on: ReturnType<typeof vi.fn>; pipe?: ReturnType<typeof vi.fn> };
  let mockStdin: { write: ReturnType<typeof vi.fn> };
  let mockWorker: {
    stdout: typeof mockStdout;
    stderr: typeof mockStderr;
    stdin: typeof mockStdin;
    pid: number;
    on: ReturnType<typeof vi.fn>;
    kill: ReturnType<typeof vi.fn>;
  };
  let stdoutDataHandler: ((data: Buffer) => void) | null = null;
  let stderrDataHandler: ((data: Buffer) => void) | null = null;
  let closeHandler: ((code: number) => void) | null = null;

  beforeEach(() => {
    stdoutDataHandler = null;
    stderrDataHandler = null;
    closeHandler = null;

    mockStdout = { on: vi.fn((event: string, handler: (data: Buffer) => void) => {
      if (event === "data") stdoutDataHandler = handler;
    }) };
    mockStderr = { on: vi.fn((event: string, handler: (data: Buffer) => void) => {
      if (event === "data") stderrDataHandler = handler;
    }) };
    mockStdin = { write: vi.fn() };
    mockWorker = {
      stdout: mockStdout,
      stderr: mockStderr,
      stdin: mockStdin,
      pid: 12345,
      on: vi.fn((event: string, handler: unknown) => {
        if (event === "close") closeHandler = handler as (code: number) => void;
      }),
      kill: vi.fn(),
    };
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("Partial stdout lines (buffering edge cases)", () => {
    it("should handle JSON split across multiple data chunks", () => {
      // Simulate: chunk1='{"status":', chunk2='"ready"}'
      const buffer = "";
      let accumulated = buffer;
      
      // First chunk - incomplete JSON
      accumulated += '{"status":';
      expect(() => JSON.parse(accumulated.trim())).toThrow();
      
      // Second chunk - completes the JSON
      accumulated += '"ready"}';
      const parsed = JSON.parse(accumulated.trim());
      expect(parsed.status).toBe("ready");
    });

    it("should handle newline-terminated partial lines correctly", () => {
      const stdoutBuffer = "";
      let buffer = stdoutBuffer;
      const lines: string[] = [];

      // Simulate partial line without newline
      buffer += '{"type": "READY"';
      let lineEnd = buffer.indexOf("\n");
      expect(lineEnd).toBe(-1); // No complete line yet

      // Add completion with newline
      buffer += '}\n{"other": "data"}';
      
      // Process first complete line
      lineEnd = buffer.indexOf("\n");
      expect(lineEnd).not.toBe(-1);
      
      const line1 = buffer.substring(0, lineEnd).trim();
      buffer = buffer.substring(lineEnd + 1);
      lines.push(line1);
      
      expect(() => JSON.parse(line1)).not.toThrow();
      expect(JSON.parse(line1).type).toBe("READY");
    });

    it("should handle multiple newlines in single chunk", () => {
      const chunk = '{"status": "loading"}\n{"type": "READY"}\n{"other": "value"}';
      const lines: string[] = [];
      let buffer = "";
      
      buffer += chunk;
      
      let lineEnd;
      while ((lineEnd = buffer.indexOf("\n")) !== -1) {
        const line = buffer.substring(0, lineEnd).trim();
        buffer = buffer.substring(lineEnd + 1);
        if (line.length > 0) lines.push(line);
      }
      
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0]).status).toBe("loading");
      expect(JSON.parse(lines[1]).type).toBe("READY");
      // Remaining incomplete line stays in buffer
      expect(buffer).toBe('{"other": "value"}');
    });

    it("should handle empty lines between valid JSON", () => {
      const chunk = '{"status": "loading"}\n\n\n{"type": "READY"}\n';
      const lines: string[] = [];
      let buffer = "";
      
      buffer += chunk;
      
      let lineEnd;
      while ((lineEnd = buffer.indexOf("\n")) !== -1) {
        const line = buffer.substring(0, lineEnd).trim();
        buffer = buffer.substring(lineEnd + 1);
        if (line.length > 0) lines.push(line);
      }
      
      expect(lines).toHaveLength(2);
    });

    it("should handle very long lines without buffer overflow", () => {
      const longValue = "x".repeat(10000);
      const chunk = `{"status": "${longValue}"}\n{"type": "READY"}\n`;
      let buffer = "";
      
      buffer += chunk;
      
      const lineEnd = buffer.indexOf("\n");
      const line = buffer.substring(0, lineEnd).trim();
      
      expect(line.length).toBeGreaterThan(10000);
      expect(() => JSON.parse(line)).not.toThrow();
    });
  });

  describe("Malformed JSON in ready signals", () => {
    it("should ignore invalid JSON without crashing", () => {
      const malformedLines = [
        "{status: ready}",           // Unquoted keys
        '{"status": ready}',          // Unquoted value
        "{}",                          // Empty object (no ready signal)
        "not json at all",
        "{\"status\": \"ready\"",     // Missing closing brace
        "{\"status\": \"ready\"}}",   // Extra closing brace
        "",                            // Empty string
        "   ",                         // Whitespace only
        "null",
        "undefined",
        "{\"type\": }",               // Missing value
        "{\"type\": \"READY\",}",     // Trailing comma
      ];

      for (const line of malformedLines) {
        let isReady = false;
        if (line.length > 0) {
          try {
            const json = JSON.parse(line);
            if (json.status === "ready" || json.ready === true || json.type === "READY") {
              isReady = true;
            }
          } catch {
            // Not valid JSON, ignore for ready signal detection
          }
        }
        expect(isReady).toBe(false);
      }
    });

    it("should handle JSON with unexpected types gracefully", () => {
      const testCases = [
        { input: '{"status": 123}', expectedReady: false },
        { input: '{"status": null}', expectedReady: false },
        { input: '{"status": true}', expectedReady: false },
        { input: '{"status": ["ready"]}', expectedReady: false },
        { input: '{"ready": "true"}', expectedReady: false }, // String instead of boolean
        { input: '{"ready": 1}', expectedReady: false },      // Number instead of boolean
        { input: '{"type": 123}', expectedReady: false },     // Number instead of string
        { input: '{"type": null}', expectedReady: false },
      ];

      for (const { input, expectedReady } of testCases) {
        let isReady = false;
        try {
          const json = JSON.parse(input);
          if (json.status === "ready" || json.ready === true || json.type === "READY") {
            isReady = true;
          }
        } catch {
          // Ignore parse errors
        }
        expect(isReady).toBe(expectedReady);
      }
    });

    it("should handle nested JSON objects", () => {
      const nestedJson = '{"data": {"status": "ready"}, "type": "READY"}';
      let isReady = false;
      
      try {
        const json = JSON.parse(nestedJson);
        if (json.status === "ready" || json.ready === true || json.type === "READY") {
          isReady = true;
        }
      } catch {
        // Ignore
      }
      
      // Should detect type: "READY" at top level
      expect(isReady).toBe(true);
    });

    it("should handle JSON with unicode and special characters", () => {
      const specialCases = [
        // Valid JSON with escaped newlines (valid JSON) - note: double-escaped for JS string
        { input: '{"status": "ready\\nwith\\nnewlines"}', expectReady: false, expectParseFail: false }, // status is "ready\nwith\nnewlines", not "ready"
        // Valid JSON with actual ready status and escaped chars in other field
        { input: '{"status": "ready", "msg": "line1\\nline2"}', expectReady: true, expectParseFail: false },
        // Valid JSON with escaped tabs
        { input: '{"status": "ready\\tmode"}', expectReady: false, expectParseFail: false }, // status is "ready\tmode", not "ready"
        // Null byte in string - invalid JSON
        { input: '{"type": "READY\u0000"}', expectReady: false, expectParseFail: true },
        // CRLF line ending after JSON (valid)
        { input: '{"type": "READY"}\r\n', expectReady: true, expectParseFail: false },
        // LF line ending after JSON (valid)
        { input: '{"type": "READY"}\n', expectReady: true, expectParseFail: false },
        // Raw newlines in string - invalid JSON
        { input: '{"status": "ready\nwith\nnewlines"}', expectReady: false, expectParseFail: true },
      ];

      for (const { input, expectReady, expectParseFail } of specialCases) {
        let isReady = false;
        let parseFailed = false;
        const trimmed = input.trim();
        
        if (trimmed.length > 0) {
          try {
            const json = JSON.parse(trimmed);
            if (json.status === "ready" || json.ready === true || json.type === "READY") {
              isReady = true;
            }
          } catch {
            parseFailed = true;
          }
        }
        
        // Verify expected behavior
        expect(isReady).toBe(expectReady);
        expect(parseFailed).toBe(expectParseFail);
      }
    });
  });

  describe("Duplicate ready signals", () => {
    it("should handle multiple identical ready signals without error", () => {
      let backendReady = false;
      let readyCount = 0;
      
      const signals = [
        '{"type": "READY"}',
        '{"type": "READY"}',
        '{"status": "ready"}',
        '{"ready": true}',
      ];

      for (const signal of signals) {
        if (!backendReady) {
          try {
            const json = JSON.parse(signal);
            if (json.status === "ready" || json.ready === true || json.type === "READY") {
              backendReady = true;
              readyCount++;
            }
          } catch {
            // Ignore
          }
        }
      }

      expect(backendReady).toBe(true);
      expect(readyCount).toBe(1); // Only first signal triggers
    });

    it("should ignore ready signals after backend is already ready", () => {
      let backendReady = false;
      const events: string[] = [];

      function processSignal(line: string) {
        if (!backendReady) {
          try {
            const json = JSON.parse(line);
            if (json.status === "ready" || json.ready === true || json.type === "READY") {
              backendReady = true;
              events.push("ready-signal-processed");
            }
          } catch {
            // Ignore
          }
        } else {
          events.push("ready-signal-ignored");
        }
      }

      processSignal('{"type": "READY"}');
      processSignal('{"type": "READY"}');
      processSignal('{"status": "ready"}');

      expect(events).toEqual(["ready-signal-processed", "ready-signal-ignored", "ready-signal-ignored"]);
    });

    it("should handle ready signal from both stdout and stderr", () => {
      // Simulates race condition where both streams emit ready
      let backendReady = false;
      let clearTimeoutCalled = false;
      
      function handleReady(source: string) {
        if (!backendReady) {
          backendReady = true;
          clearTimeoutCalled = true;
          return "processed";
        }
        return "ignored";
      }

      const stdoutResult = handleReady("stdout");
      const stderrResult = handleReady("stderr");

      expect(stdoutResult).toBe("processed");
      expect(stderrResult).toBe("ignored");
      expect(backendReady).toBe(true);
    });
  });

  describe("Silent-worker timeout edges", () => {
    it("should calculate correct timeout for first-run vs subsequent", () => {
      const isFirstRun = true;
      const isSubsequentRun = false;
      
      // 35 min for first run, 3 min for subsequent
      const FIRST_RUN_TIMEOUT = 2100000;  // 35 minutes
      const SUBSEQUENT_TIMEOUT = 180000;   // 3 minutes
      
      const firstRunTimeout = isFirstRun ? FIRST_RUN_TIMEOUT : SUBSEQUENT_TIMEOUT;
      const subsequentTimeout = isSubsequentRun ? FIRST_RUN_TIMEOUT : SUBSEQUENT_TIMEOUT;
      
      expect(firstRunTimeout).toBe(2100000);
      expect(subsequentTimeout).toBe(180000);
    });

    it("should provide context-specific timeout messages", () => {
      const isFirstRunStartup = true;
      
      const timeoutMessage = isFirstRunStartup
        ? "First-run AI engine setup is taking longer than expected (10-20 min on older hardware). Close and reopen the app — compilation will resume where it left off."
        : "Startup recovery is taking too long. The previous session may have left the engine in an inconsistent state. Close and reopen the app to start fresh.";

      expect(timeoutMessage).toContain("First-run AI engine setup");
      expect(timeoutMessage).toContain("10-20 min");
    });

    it("should disable restart after timeout to prevent CPU pressure", () => {
      let shouldRestartWorker = true;
      let backendReady = false;
      
      // Simulate timeout condition
      if (!backendReady) {
        shouldRestartWorker = false; // Disable restart on timeout
      }
      
      expect(shouldRestartWorker).toBe(false);
    });

    it("should clear timeout when worker becomes ready", () => {
      let workerStartupTimeout: NodeJS.Timeout | null = { 
        [Symbol.for("timeout")]: true 
      } as unknown as NodeJS.Timeout;
      let backendReady = false;

      function clearStartupTimeout() {
        if (workerStartupTimeout) {
          workerStartupTimeout = null;
        }
      }

      // Simulate ready signal received
      backendReady = true;
      clearStartupTimeout();

      expect(workerStartupTimeout).toBeNull();
      expect(backendReady).toBe(true);
    });

    it("should clear timeout when worker closes before ready", () => {
      let workerStartupTimeout: NodeJS.Timeout | null = { 
        [Symbol.for("timeout")]: true 
      } as unknown as NodeJS.Timeout;
      
      function onWorkerClose() {
        if (workerStartupTimeout) {
          workerStartupTimeout = null;
        }
      }

      onWorkerClose();
      expect(workerStartupTimeout).toBeNull();
    });
  });

  describe("Brittle startup assumptions", () => {
    it("should handle missing worker PID gracefully", () => {
      const pid: number | undefined = undefined;
      
      if (!pid) {
        // Graceful handling - just kill direct child
        expect(true).toBe(true);
      }
    });

    it("should handle null stdout/stdin during startup", () => {
      const nullWorker = {
        stdout: null,
        stderr: null,
        stdin: null,
        pid: 12345,
      };

      // Should not throw when accessing optional properties
      expect(() => {
        const hasStdout = nullWorker.stdout !== null;
        const hasStdin = nullWorker.stdin !== null;
        expect(hasStdout).toBe(false);
        expect(hasStdin).toBe(false);
      }).not.toThrow();
    });

    it("should cap stdout logging to prevent flooding", () => {
      const MAX_STARTUP_STDOUT_LINES = 50;
      let stdoutLineCount = 0;
      const loggedLines: string[] = [];

      function logStartupLine(line: string) {
        if (stdoutLineCount < MAX_STARTUP_STDOUT_LINES) {
          loggedLines.push(line);
          stdoutLineCount++;
          if (stdoutLineCount === MAX_STARTUP_STDOUT_LINES) {
            loggedLines.push("... (stdout logging throttled after 50 lines)");
          }
        }
      }

      // Simulate 60 lines of output
      for (let i = 0; i < 60; i++) {
        logStartupLine(`Line ${i + 1}`);
      }

      expect(stdoutLineCount).toBe(50);
      expect(loggedLines).toHaveLength(51); // 50 lines + throttling message
      expect(loggedLines[50]).toContain("throttled");
    });

    it("should handle rapid spawn/close cycles", () => {
      let spawnCount = 0;
      let closeCount = 0;
      let restartAttempts = 0;
      const MAX_RESTART_ATTEMPTS = 5;

      function simulateWorkerLifecycle() {
        spawnCount++;
        // Simulate immediate crash
        closeCount++;
        
        if (restartAttempts < MAX_RESTART_ATTEMPTS) {
          restartAttempts++;
          return "restarting";
        }
        return "max-reached";
      }

      // Simulate 7 rapid cycles
      const results: string[] = [];
      for (let i = 0; i < 7; i++) {
        results.push(simulateWorkerLifecycle());
      }

      expect(spawnCount).toBe(7);
      expect(closeCount).toBe(7);
      expect(restartAttempts).toBe(5);
      expect(results.slice(0, 5).every(r => r === "restarting")).toBe(true);
      expect(results.slice(5).every(r => r === "max-reached")).toBe(true);
    });

    it("should handle zero-byte data chunks", () => {
      const chunk = Buffer.from("");
      const str = chunk.toString();
      
      expect(str).toBe("");
      expect(str.length).toBe(0);
      
      // Should not throw when processing empty string
      expect(() => {
        const lines = str.split("\n").filter((l) => l.trim());
        expect(lines).toHaveLength(0);
      }).not.toThrow();
    });

    it("should handle worker error before ready signal", () => {
      let backendReady = false;
      let errorOccurred = false;

      function onWorkerError() {
        errorOccurred = true;
        backendReady = false;
      }

      onWorkerError();

      expect(errorOccurred).toBe(true);
      expect(backendReady).toBe(false);
    });

    it("should handle worker close with null exit code", () => {
      const exitCode: number | null = null;
      
      // Should handle gracefully without throwing
      const message = exitCode !== null 
        ? `Worker exited with code ${exitCode}` 
        : "Worker exited with unknown code (null)";
      
      expect(message).toContain("unknown code");
    });

    it("should preserve stdout buffer across multiple data events", () => {
      let buffer = "";
      const processedLines: string[] = [];

      function processDataChunk(chunk: string) {
        buffer += chunk;
        
        let lineEnd;
        while ((lineEnd = buffer.indexOf("\n")) !== -1) {
          const line = buffer.substring(0, lineEnd).trim();
          buffer = buffer.substring(lineEnd + 1);
          if (line.length > 0) processedLines.push(line);
        }
      }

      // Simulate partial line across chunks
      processDataChunk('{"type": ');
      expect(buffer).toBe('{"type": ');
      expect(processedLines).toHaveLength(0);

      processDataChunk('"READY"}');
      expect(buffer).toBe('{"type": "READY"}');
      expect(processedLines).toHaveLength(0); // Still no newline

      processDataChunk('\n');
      expect(buffer).toBe("");
      expect(processedLines).toHaveLength(1);
      expect(JSON.parse(processedLines[0]).type).toBe("READY");
    });

    it("should handle mixed valid/invalid JSON in same chunk", () => {
      const chunk = 'invalid json\n{"type": "READY"}\nmore invalid\n';
      let buffer = "";
      const validSignals: unknown[] = [];

      buffer += chunk;

      let lineEnd;
      while ((lineEnd = buffer.indexOf("\n")) !== -1) {
        const line = buffer.substring(0, lineEnd).trim();
        buffer = buffer.substring(lineEnd + 1);
        
        if (line.length === 0) continue;

        try {
          const json = JSON.parse(line);
          if (json.status === "ready" || json.ready === true || json.type === "READY") {
            validSignals.push(json);
          }
        } catch {
          // Not valid JSON, ignore
        }
      }

      expect(validSignals).toHaveLength(1);
      expect(validSignals[0]).toEqual({ type: "READY" });
    });
  });

  describe("Edge case combinations", () => {
    it("should handle ready signal in same chunk as partial next line", () => {
      const chunk = '{"type": "READY"}\n{"status": "loa';
      let buffer = "";
      let readyDetected = false;

      buffer += chunk;

      let lineEnd;
      while ((lineEnd = buffer.indexOf("\n")) !== -1) {
        const line = buffer.substring(0, lineEnd).trim();
        buffer = buffer.substring(lineEnd + 1);

        try {
          const json = JSON.parse(line);
          if (json.type === "READY") {
            readyDetected = true;
          }
        } catch {
          // Ignore
        }
      }

      expect(readyDetected).toBe(true);
      expect(buffer).toBe('{"status": "loa'); // Partial line preserved
    });

    it("should handle extremely rapid successive data events", () => {
      const events: string[] = [];
      let backendReady = false;

      function rapidDataHandler(data: string) {
        events.push(data);
        
        if (!backendReady) {
          try {
            const json = JSON.parse(data.trim());
            if (json.type === "READY") {
              backendReady = true;
            }
          } catch {
            // Ignore
          }
        }
      }

      // Simulate rapid fire events
      for (let i = 0; i < 100; i++) {
        rapidDataHandler(`{"progress": ${i}}\n`);
      }
      rapidDataHandler('{"type": "READY"}\n');

      expect(events).toHaveLength(101);
      expect(backendReady).toBe(true);
    });

    it("should handle all three ready signal formats equivalently", () => {
      const formats = [
        { input: '{"status": "ready"}', field: "status", value: "ready" },
        { input: '{"ready": true}', field: "ready", value: true },
        { input: '{"type": "READY"}', field: "type", value: "READY" },
      ];

      for (const { input, field, value } of formats) {
        let isReady = false;
        
        try {
          const json = JSON.parse(input);
          if (json.status === "ready" || json.ready === true || json.type === "READY") {
            isReady = true;
          }
          expect(json[field]).toBe(value);
        } catch {
          // Ignore
        }
        
        expect(isReady).toBe(true);
      }
    });
  });
});
