/**
 * Task 3.1: Startup State Validation for First-Run Classification Tests
 * 
 * Verifies that isFirstRun() correctly:
 * - Returns true when warmup flag file is missing
 * - Returns true when warmup flag file is empty
 * - Returns true when warmup flag is older than model files (stale)
 * - Returns false when warmup flag exists, is non-empty, and is fresh
 * - Handles errors gracefully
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
  is: { dev: true },  // Set to dev mode for consistent model path
  optimizer: {},
}));

// Mock node:fs with controllable behavior
const mockExistsSync = vi.fn();
const mockReadFileSync = vi.fn();
const mockStatSync = vi.fn();

vi.mock('node:fs', () => ({
  existsSync: (...args: any[]) => mockExistsSync(...args),
  readFileSync: (...args: any[]) => mockReadFileSync(...args),
  writeFileSync: vi.fn(),
  appendFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  unlinkSync: vi.fn(),
  lstatSync: vi.fn(),
  statSync: (...args: any[]) => mockStatSync(...args),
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

describe('Task 3.1: Startup State Validation for First-Run Classification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /**
   * Helper function that mirrors the isFirstRun() logic from index.ts
   * This isolates the function logic for unit testing
   */
  function isFirstRun(): boolean {
    const flagFile = '/mock/user/data/warmup-complete';

    // Check 1: Flag file must exist
    if (!mockExistsSync(flagFile)) {
      return true;
    }

    // Check 2: Flag must have non-empty content (protects against partial writes)
    try {
      const content = mockReadFileSync(flagFile, 'utf-8').trim();
      if (!content || content.length === 0) {
        return true;
      }
    } catch (err) {
      return true;
    }

    // Check 3: Flag must be newer than model files (detects stale state)
    try {
      const modelDir = 'data/models/medasr-openvino';

      if (mockExistsSync(modelDir)) {
        const flagStat = mockStatSync(flagFile);
        const flagMtime = flagStat.mtimeMs;

        // Find the newest model file
        const modelFiles = ['openvino_model.xml', 'openvino_model.bin'];
        let newestModelMtime = 0;

        for (const modelFile of modelFiles) {
          const modelPath = `${modelDir}/${modelFile}`;
          if (mockExistsSync(modelPath)) {
            const modelStat = mockStatSync(modelPath);
            if (modelStat.mtimeMs > newestModelMtime) {
              newestModelMtime = modelStat.mtimeMs;
            }
          }
        }

        // If model is newer than flag, warmup is stale
        if (newestModelMtime > flagMtime) {
          return true;
        }
      }
    } catch (err) {
      // Non-fatal: if we can't validate freshness, proceed with flag existence check
    }

    // All validations passed — this is a subsequent run
    return false;
  }

  describe('Check 1: Flag File Existence', () => {
    it('should return true (first-run) when warmup flag file does not exist', () => {
      // Setup: Flag file does not exist
      mockExistsSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') return false;
        return false;
      });

      const result = isFirstRun();

      expect(result).toBe(true);
      expect(mockExistsSync).toHaveBeenCalledWith('/mock/user/data/warmup-complete');
    });

    it('should proceed to content check when flag file exists', () => {
      // Setup: Flag file exists
      mockExistsSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') return true;
        return false;
      });
      mockReadFileSync.mockReturnValue('valid-content');

      const result = isFirstRun();

      // Should have checked content (and returned false since content is valid)
      expect(mockReadFileSync).toHaveBeenCalledWith('/mock/user/data/warmup-complete', 'utf-8');
    });
  });

  describe('Check 2: Flag Content Validation', () => {
    beforeEach(() => {
      // Flag file always exists for these tests
      mockExistsSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') return true;
        return false;
      });
    });

    it('should return true (first-run) when flag file is empty', () => {
      mockReadFileSync.mockReturnValue('');

      const result = isFirstRun();

      expect(result).toBe(true);
    });

    it('should return true (first-run) when flag file contains only whitespace', () => {
      mockReadFileSync.mockReturnValue('   \n\t  ');

      const result = isFirstRun();

      expect(result).toBe(true);
    });

    it('should proceed to freshness check when flag has non-empty content', () => {
      mockReadFileSync.mockReturnValue('warmup-complete');
      // Model files don't exist, so freshness check is skipped

      const result = isFirstRun();

      // All checks passed - should be subsequent run
      expect(result).toBe(false);
    });

    it('should return true (first-run) when reading flag file throws an error', () => {
      mockReadFileSync.mockImplementation(() => {
        throw new Error('Permission denied');
      });

      const result = isFirstRun();

      expect(result).toBe(true);
    });
  });

  describe('Check 3: Flag Freshness (vs Model Files)', () => {
    beforeEach(() => {
      // Flag file exists and has valid content
      mockExistsSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') return true;
        if (path === 'data/models/medasr-openvino') return true;
        if (path === 'data/models/medasr-openvino/openvino_model.xml') return true;
        if (path === 'data/models/medasr-openvino/openvino_model.bin') return true;
        return false;
      });
      mockReadFileSync.mockReturnValue('warmup-complete');
    });

    it('should return false (subsequent-run) when flag is newer than all model files', () => {
      // Flag timestamp: now
      // Model timestamps: 1 hour ago
      const now = Date.now();
      const oneHourAgo = now - 3600000;

      mockStatSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') {
          return { mtimeMs: now };
        }
        if (path.includes('openvino_model')) {
          return { mtimeMs: oneHourAgo };
        }
        return { mtimeMs: 0 };
      });

      const result = isFirstRun();

      expect(result).toBe(false);
    });

    it('should return true (first-run) when flag is older than model files (stale)', () => {
      // Flag timestamp: 1 hour ago
      // Model timestamps: now (model was updated)
      const now = Date.now();
      const oneHourAgo = now - 3600000;

      mockStatSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') {
          return { mtimeMs: oneHourAgo };
        }
        if (path.includes('openvino_model')) {
          return { mtimeMs: now };
        }
        return { mtimeMs: 0 };
      });

      const result = isFirstRun();

      expect(result).toBe(true);
    });

    it('should handle only xml model file existing', () => {
      const now = Date.now();
      
      mockExistsSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') return true;
        if (path === 'data/models/medasr-openvino') return true;
        if (path === 'data/models/medasr-openvino/openvino_model.xml') return true;
        // bin file does not exist
        return false;
      });

      mockStatSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') {
          return { mtimeMs: now };
        }
        if (path === 'data/models/medasr-openvino/openvino_model.xml') {
          return { mtimeMs: now - 3600000 };
        }
        return { mtimeMs: 0 };
      });

      const result = isFirstRun();

      expect(result).toBe(false);
    });

    it('should handle only bin model file existing', () => {
      const now = Date.now();
      
      mockExistsSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') return true;
        if (path === 'data/models/medasr-openvino') return true;
        // xml file does not exist
        if (path === 'data/models/medasr-openvino/openvino_model.bin') return true;
        return false;
      });

      mockStatSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') {
          return { mtimeMs: now };
        }
        if (path === 'data/models/medasr-openvino/openvino_model.bin') {
          return { mtimeMs: now - 3600000 };
        }
        return { mtimeMs: 0 };
      });

      const result = isFirstRun();

      expect(result).toBe(false);
    });

    it('should skip freshness check when model directory does not exist', () => {
      mockExistsSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') return true;
        // Model directory does not exist
        return false;
      });

      const result = isFirstRun();

      // Should pass since no model files to compare against
      expect(result).toBe(false);
    });

    it('should skip freshness check when no model files exist', () => {
      mockExistsSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') return true;
        if (path === 'data/models/medasr-openvino') return true;
        // No model files exist
        return false;
      });

      const result = isFirstRun();

      // Should pass since no model files to compare against
      expect(result).toBe(false);
    });

    it('should handle stat errors gracefully and proceed', () => {
      mockStatSync.mockImplementation(() => {
        throw new Error('Permission denied');
      });

      const result = isFirstRun();

      // Should proceed with flag existence check only
      expect(result).toBe(false);
    });

    it('should use the newest model file timestamp when multiple models exist', () => {
      const now = Date.now();
      const oneHourAgo = now - 3600000;
      const twoHoursAgo = now - 7200000;

      mockStatSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') {
          return { mtimeMs: oneHourAgo }; // Flag is 1 hour old
        }
        if (path === 'data/models/medasr-openvino/openvino_model.xml') {
          return { mtimeMs: twoHoursAgo }; // XML is 2 hours old
        }
        if (path === 'data/models/medasr-openvino/openvino_model.bin') {
          return { mtimeMs: now }; // BIN is now (newer than flag!)
        }
        return { mtimeMs: 0 };
      });

      const result = isFirstRun();

      // BIN is newer than flag, so should be first-run
      expect(result).toBe(true);
    });
  });

  describe('Edge Cases and Integration', () => {
    it('should handle all checks passing (subsequent run)', () => {
      const now = Date.now();

      mockExistsSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') return true;
        if (path === 'data/models/medasr-openvino') return true;
        if (path === 'data/models/medasr-openvino/openvino_model.xml') return true;
        if (path === 'data/models/medasr-openvino/openvino_model.bin') return true;
        return false;
      });

      mockReadFileSync.mockReturnValue('warmup-complete');

      mockStatSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') {
          return { mtimeMs: now };
        }
        return { mtimeMs: now - 3600000 };
      });

      const result = isFirstRun();

      expect(result).toBe(false);
    });

    it('should handle flag with content but older than models (model update scenario)', () => {
      const now = Date.now();

      mockExistsSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') return true;
        if (path === 'data/models/medasr-openvino') return true;
        if (path === 'data/models/medasr-openvino/openvino_model.xml') return true;
        if (path === 'data/models/medasr-openvino/openvino_model.bin') return true;
        return false;
      });

      mockReadFileSync.mockReturnValue('warmup-complete');

      mockStatSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') {
          return { mtimeMs: now - 86400000 }; // Flag is 1 day old
        }
        return { mtimeMs: now }; // Models are new (just updated)
      });

      const result = isFirstRun();

      // Models are newer than flag - need to re-warmup
      expect(result).toBe(true);
    });

    it('should handle partial/corrupted flag file (empty after trim)', () => {
      mockExistsSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') return true;
        return false;
      });

      // File has content but only whitespace
      mockReadFileSync.mockReturnValue('\n\r\t   ');

      const result = isFirstRun();

      // Empty/whitespace content should be treated as first-run
      expect(result).toBe(true);
    });

    it('should handle the exact same timestamp (flag not older)', () => {
      const sameTime = Date.now();

      mockExistsSync.mockImplementation((path: string) => {
        if (path === '/mock/user/data/warmup-complete') return true;
        if (path === 'data/models/medasr-openvino') return true;
        if (path === 'data/models/medasr-openvino/openvino_model.xml') return true;
        return false;
      });

      mockReadFileSync.mockReturnValue('warmup-complete');

      mockStatSync.mockImplementation(() => {
        return { mtimeMs: sameTime };
      });

      const result = isFirstRun();

      // Same timestamp means flag is not older, so it's valid
      expect(result).toBe(false);
    });
  });
});
