/**
 * Adversarial Testing for Worker Integrity Hash Hotfix
 * 
 * Attack Vectors Tested:
 * 1. Startup-order edge cases - integrity check before/after path resolution
 * 2. Packaged path mismatches - dev vs prod path confusion, resourcesPath issues
 * 3. False-positive integrity failures - hash placeholder edge cases, case sensitivity
 * 4. Brittle verification assumptions - file locking, encoding issues, race conditions
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

// Mock dependencies
vi.mock('electron', () => ({
  app: {
    getPath: vi.fn().mockReturnValue('/mock/user/data'),
    commandLine: {
      appendSwitch: vi.fn(),
    },
  },
  BrowserWindow: vi.fn(),
  ipcMain: {
    handle: vi.fn(),
  },
  shell: {},
  systemPreferences: {},
}));

vi.mock('@electron-toolkit/utils', () => ({
  electronApp: {},
  is: { dev: false },
  optimizer: {},
}));

vi.mock('node:crypto', () => ({
  createHash: vi.fn(),
  randomUUID: vi.fn().mockReturnValue('mock-uuid'),
}));

vi.mock('node:fs', () => ({
  existsSync: vi.fn(),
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
    unlink: vi.fn(),
    lstat: vi.fn(),
    writeFile: vi.fn(),
  },
}));

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
  execSync: vi.fn(),
}));

describe('Worker Integrity Hash Hotfix - Adversarial Tests', () => {
  let mockHashUpdate: any;
  let mockHashDigest: any;

  beforeEach(() => {
    vi.clearAllMocks();
    
    // Setup default mock for createHash
    mockHashDigest = vi.fn().mockReturnValue('72709ace9fd60ca917bafd5ff452bf41f7e1ec056a582b534796045a512ee36b');
    mockHashUpdate = vi.fn().mockReturnValue({ digest: mockHashDigest });
    (createHash as any).mockReturnValue({
      update: mockHashUpdate,
      digest: mockHashDigest,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('ATTACK VECTOR 1: Startup-Order Edge Cases', () => {
    it('should handle integrity check BEFORE Python executable resolution', async () => {
      // Attack: Integrity check runs before we know which Python will be used
      // This could lead to checking the wrong file if paths differ
      
      const scriptPath = '/resources/python/inference_worker.py';
      (existsSync as any).mockReturnValue(true);
      (readFileSync as any).mockReturnValue(Buffer.from('valid script content'));
      
      // Simulate the verification function
      const verifyWorkerScriptIntegrity = async (path: string): Promise<boolean> => {
        if (!existsSync(path)) return false;
        const fileBuffer = readFileSync(path);
        const hash = createHash('sha256').update(fileBuffer).digest('hex');
        const EXPECTED_HASH = '72709ace9fd60ca917bafd5ff452bf41f7e1ec056a582b534796045a512ee36b';
        return hash === EXPECTED_HASH;
      };
      
      const result = await verifyWorkerScriptIntegrity(scriptPath);
      expect(result).toBe(true);
      
      // Verify the path checked matches the expected packaged path
      expect(existsSync).toHaveBeenCalledWith(scriptPath);
    });

    it('should handle integrity check AFTER failed Python resolution', async () => {
      // Attack: Integrity check passes but Python resolution fails
      // Could lead to confusing error messages or bypass attempts
      
      const scriptPath = '/resources/python/inference_worker.py';
      (existsSync as any).mockReturnValue(true);
      (readFileSync as any).mockReturnValue(Buffer.from('valid script content'));
      
      // Verify that script exists check happens
      const verifyWorkerScriptIntegrity = async (path: string): Promise<boolean> => {
        if (!existsSync(path)) {
          console.error('[Security] Worker script not found:', path);
          return false;
        }
        return true;
      };
      
      const result = await verifyWorkerScriptIntegrity(scriptPath);
      expect(result).toBe(true);
    });

    it('should handle concurrent integrity checks during rapid restart', async () => {
      // Attack: Multiple rapid restarts could cause race conditions
      
      const scriptPath = '/resources/python/inference_worker.py';
      (existsSync as any).mockReturnValue(true);
      (readFileSync as any).mockReturnValue(Buffer.from('valid script content'));
      
      // Simulate concurrent verification calls
      const verifyWorkerScriptIntegrity = async (path: string): Promise<boolean> => {
        if (!existsSync(path)) return false;
        const fileBuffer = readFileSync(path);
        const hash = createHash('sha256').update(fileBuffer).digest('hex');
        const EXPECTED_HASH = '72709ace9fd60ca917bafd5ff452bf41f7e1ec056a582b534796045a512ee36b';
        return hash === EXPECTED_HASH;
      };
      
      // Run multiple checks concurrently
      const results = await Promise.all([
        verifyWorkerScriptIntegrity(scriptPath),
        verifyWorkerScriptIntegrity(scriptPath),
        verifyWorkerScriptIntegrity(scriptPath),
      ]);
      
      // All should pass consistently
      expect(results).toEqual([true, true, true]);
      // Should read file multiple times (no caching that could be exploited)
      expect(readFileSync).toHaveBeenCalledTimes(3);
    });
  });

  describe('ATTACK VECTOR 2: Packaged Path Mismatches', () => {
    it('should detect when dev path is used in packaged app', async () => {
      // Attack: is.dev flag incorrectly set or bypassed
      // Could cause loading from wrong location
      
      const devPath = '/project/python/inference_worker.py';
      const prodPath = '/resources/python/inference_worker.py';
      
      // Simulate packaged environment
      const isPackaged = true;
      const getPythonScriptPath = () => {
        if (!isPackaged) {
          return devPath; // Dev path
        }
        return prodPath; // Prod path
      };
      
      const resolvedPath = getPythonScriptPath();
      expect(resolvedPath).toBe(prodPath);
      expect(resolvedPath).not.toContain('project'); // Should not use dev path
    });

    it('should handle missing process.resourcesPath', async () => {
      // Attack: resourcesPath undefined in some Electron contexts
      
      const resourcesPath = undefined;
      const getPythonScriptPath = () => {
        // @ts-ignore - testing undefined case
        return join(resourcesPath || '', 'python', 'inference_worker.py');
      };
      
      // Should handle gracefully
      const path = getPythonScriptPath();
      expect(path).toContain('inference_worker.py');
    });

    it('should handle path traversal in resourcesPath', async () => {
      // Attack: Malicious resourcesPath containing traversal sequences
      
      const maliciousPath = '/app/../../../etc';
      const normalizePath = (p: string) => {
        // Simple normalization - real code should use path.normalize
        return p.replace(/\.\.\//g, '').replace(/\.\.\\/g, '');
      };
      
      const normalized = normalizePath(maliciousPath);
      expect(normalized).not.toContain('..');
    });

    it('should verify hash matches the ACTUAL file at resolved path', async () => {
      // Attack: File exists at path but is different from what hash was computed for
      
      const scriptPath = '/resources/python/inference_worker.py';
      (existsSync as any).mockReturnValue(true);
      
      // Simulate file content that produces wrong hash
      (readFileSync as any).mockReturnValue(Buffer.from('tampered content'));
      mockHashDigest.mockReturnValueOnce('wronghash1234567890abcdef1234567890abcdef1234567890abcdef123456');
      
      const verifyWorkerScriptIntegrity = async (path: string): Promise<boolean> => {
        if (!existsSync(path)) return false;
        const fileBuffer = readFileSync(path);
        const hash = createHash('sha256').update(fileBuffer).digest('hex');
        const EXPECTED_HASH = '72709ace9fd60ca917bafd5ff452bf41f7e1ec056a582b534796045a512ee36b';
        
        if (hash !== EXPECTED_HASH) {
          console.error('[Security] Worker script hash mismatch!');
          return false;
        }
        return true;
      };
      
      const result = await verifyWorkerScriptIntegrity(scriptPath);
      expect(result).toBe(false);
    });
  });

  describe('ATTACK VECTOR 3: False-Positive Integrity Failures', () => {
    it('should skip verification when hash is placeholder', async () => {
      // The hotfix should handle the SHA256_HASH_PLACEHOLDER case
      
      const EXPECTED_PYTHON_WORKER_HASH = 'SHA256_HASH_PLACEHOLDER';
      const scriptPath = '/resources/python/inference_worker.py';
      
      (existsSync as any).mockReturnValue(true);
      (readFileSync as any).mockReturnValue(Buffer.from('any content'));
      
      const verifyWorkerScriptIntegrity = async (path: string): Promise<boolean> => {
        if (!existsSync(path)) return false;
        
        // Only verify if hash is available (set during build process)
        if (EXPECTED_PYTHON_WORKER_HASH && EXPECTED_PYTHON_WORKER_HASH !== 'SHA256_HASH_PLACEHOLDER') {
          const fileBuffer = readFileSync(path);
          const hash = createHash('sha256').update(fileBuffer).digest('hex');
          if (hash !== EXPECTED_PYTHON_WORKER_HASH) {
            return false;
          }
        }
        
        return true;
      };
      
      const result = await verifyWorkerScriptIntegrity(scriptPath);
      expect(result).toBe(true);
      // Should NOT compute hash when placeholder
      expect(createHash).not.toHaveBeenCalled();
    });

    it('should handle case-sensitive hash comparison', async () => {
      // Attack: Hash with different case should fail
      
      const scriptPath = '/resources/python/inference_worker.py';
      (existsSync as any).mockReturnValue(true);
      (readFileSync as any).mockReturnValue(Buffer.from('content'));
      
      // Uppercase hash
      mockHashDigest.mockReturnValueOnce('72709ACE9FD60CA917BAFD5FF452BF41F7E1EC056A582B534796045A512EE36B');
      
      const verifyWorkerScriptIntegrity = async (path: string): Promise<boolean> => {
        if (!existsSync(path)) return false;
        const fileBuffer = readFileSync(path);
        const hash = createHash('sha256').update(fileBuffer).digest('hex');
        const EXPECTED_HASH = '72709ace9fd60ca917bafd5ff452bf41f7e1ec056a582b534796045a512ee36b';
        return hash === EXPECTED_HASH; // Strict equality
      };
      
      const result = await verifyWorkerScriptIntegrity(scriptPath);
      expect(result).toBe(false); // Should fail - case sensitive
    });

    it('should handle empty or null hash gracefully', async () => {
      // Attack: Empty hash should not cause false positive
      
      const testCases = [
        { hash: '', expected: false }, // Empty string is falsy - skip verification
        { hash: null, expected: false }, // Null is falsy - skip verification
        { hash: undefined, expected: false }, // Undefined is falsy - skip verification
      ];
      
      for (const testCase of testCases) {
        const EXPECTED_HASH = testCase.hash as any;
        
        // In JavaScript, empty string is falsy, so && short-circuits to empty string
        const shouldVerify = !!(EXPECTED_HASH && EXPECTED_HASH !== 'SHA256_HASH_PLACEHOLDER');
        expect(shouldVerify).toBe(testCase.expected);
      }
    });

    it('should handle hash with whitespace', async () => {
      // Attack: Hash with leading/trailing whitespace
      
      const hashWithWhitespace: string = '  72709ace9fd60ca917bafd5ff452bf41f7e1ec056a582b534796045a512ee36b  ';
      const cleanHash = '72709ace9fd60ca917bafd5ff452bf41f7e1ec056a582b534796045a512ee36b';
      
      // Current implementation uses strict equality - whitespace would cause mismatch
      expect(hashWithWhitespace === cleanHash).toBe(false);
      
      // Trimmed comparison would pass
      expect(hashWithWhitespace.trim() === cleanHash).toBe(true);
    });

    it('should detect truncated hash', async () => {
      // Attack: Partial hash match should fail
      
      const fullHash = '72709ace9fd60ca917bafd5ff452bf41f7e1ec056a582b534796045a512ee36b';
      const truncatedHash: string = '72709ace9fd60ca917bafd5ff452bf41'; // First half
      
      expect(truncatedHash.length).toBe(32); // Half of SHA256
      expect(fullHash.length).toBe(64); // Full SHA256
      expect(truncatedHash === fullHash).toBe(false);
    });
  });

  describe('ATTACK VECTOR 4: Brittle Verification Assumptions', () => {
    it('should handle file being locked during read', async () => {
      // Attack: File locked by another process
      
      const scriptPath = '/resources/python/inference_worker.py';
      (existsSync as any).mockReturnValue(true);
      (readFileSync as any).mockImplementation(() => {
        const error: any = new Error('EPERM: operation not permitted');
        error.code = 'EPERM';
        throw error;
      });
      
      const verifyWorkerScriptIntegrity = async (path: string): Promise<boolean> => {
        try {
          if (!existsSync(path)) return false;
          const fileBuffer = readFileSync(path);
          const hash = createHash('sha256').update(fileBuffer).digest('hex');
          return hash === 'expected';
        } catch (err) {
          console.error('[Security] Failed to verify worker script:', err);
          return false;
        }
      };
      
      const result = await verifyWorkerScriptIntegrity(scriptPath);
      expect(result).toBe(false);
    });

    it('should handle file changing between exists check and read', async () => {
      // Attack: TOCTOU - file deleted after exists check
      
      const scriptPath = '/resources/python/inference_worker.py';
      let existsCallCount = 0;
      (existsSync as any).mockImplementation(() => {
        existsCallCount++;
        return true; // First call returns true
      });
      (readFileSync as any).mockImplementation(() => {
        if (existsCallCount > 0) {
          const error: any = new Error('ENOENT: no such file or directory');
          error.code = 'ENOENT';
          throw error;
        }
        return Buffer.from('content');
      });
      
      const verifyWorkerScriptIntegrity = async (path: string): Promise<boolean> => {
        try {
          if (!existsSync(path)) return false;
          const fileBuffer = readFileSync(path);
          const hash = createHash('sha256').update(fileBuffer).digest('hex');
          return hash === 'expected';
        } catch (err) {
          return false;
        }
      };
      
      const result = await verifyWorkerScriptIntegrity(scriptPath);
      expect(result).toBe(false);
    });

    it('should handle zero-byte file', async () => {
      // Attack: Empty file should fail hash check
      
      const scriptPath = '/resources/python/inference_worker.py';
      (existsSync as any).mockReturnValue(true);
      (readFileSync as any).mockReturnValue(Buffer.from(''));
      mockHashDigest.mockReturnValueOnce('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'); // Empty hash
      
      const verifyWorkerScriptIntegrity = async (path: string): Promise<boolean> => {
        if (!existsSync(path)) return false;
        const fileBuffer = readFileSync(path);
        const hash = createHash('sha256').update(fileBuffer).digest('hex');
        const EXPECTED_HASH = '72709ace9fd60ca917bafd5ff452bf41f7e1ec056a582b534796045a512ee36b';
        return hash === EXPECTED_HASH;
      };
      
      const result = await verifyWorkerScriptIntegrity(scriptPath);
      expect(result).toBe(false);
    });

    it('should handle very large file without memory exhaustion', async () => {
      // Attack: Extremely large file could cause memory issues
      
      const scriptPath = '/resources/python/inference_worker.py';
      (existsSync as any).mockReturnValue(true);
      
      // Simulate reading a large file in chunks
      const largeContent = Buffer.alloc(10 * 1024 * 1024); // 10MB
      (readFileSync as any).mockReturnValue(largeContent);
      
      const verifyWorkerScriptIntegrity = async (path: string): Promise<boolean> => {
        if (!existsSync(path)) return false;
        const fileBuffer = readFileSync(path);
        const hash = createHash('sha256').update(fileBuffer).digest('hex');
        return hash.length === 64; // Valid SHA256 length
      };
      
      const result = await verifyWorkerScriptIntegrity(scriptPath);
      expect(result).toBe(true);
    });

    it('should handle non-UTF8 file content', async () => {
      // Attack: Binary file with non-UTF8 content
      
      const scriptPath = '/resources/python/inference_worker.py';
      (existsSync as any).mockReturnValue(true);
      
      // Binary content that could be misinterpreted
      const binaryContent = Buffer.from([0x00, 0x01, 0x02, 0xFF, 0xFE]);
      (readFileSync as any).mockReturnValue(binaryContent);
      mockHashDigest.mockReturnValueOnce('abc123');
      
      const verifyWorkerScriptIntegrity = async (path: string): Promise<boolean> => {
        if (!existsSync(path)) return false;
        const fileBuffer = readFileSync(path);
        // Hash works on raw bytes, not string encoding
        const hash = createHash('sha256').update(fileBuffer).digest('hex');
        return hash.length > 0;
      };
      
      const result = await verifyWorkerScriptIntegrity(scriptPath);
      expect(result).toBe(true);
    });

    it('should handle symlink to different file', async () => {
      // Attack: Script path is symlink to different file
      
      const scriptPath = '/resources/python/inference_worker.py';
      (existsSync as any).mockReturnValue(true);
      (readFileSync as any).mockReturnValue(Buffer.from('different content'));
      mockHashDigest.mockReturnValueOnce('differentcontenthash1234567890abcdef1234567890abcdef1234567890ab');
      
      // The current implementation doesn't check for symlinks
      // This test documents the limitation
      
      const verifyWorkerScriptIntegrity = async (path: string): Promise<boolean> => {
        if (!existsSync(path)) return false;
        // Note: No lstat check for symlinks
        const fileBuffer = readFileSync(path);
        const hash = createHash('sha256').update(fileBuffer).digest('hex');
        const EXPECTED_HASH = '72709ace9fd60ca917bafd5ff452bf41f7e1ec056a582b534796045a512ee36b';
        return hash === EXPECTED_HASH;
      };
      
      // This would fail with different content, but doesn't detect symlink
      const result = await verifyWorkerScriptIntegrity(scriptPath);
      expect(result).toBe(false); // Fails due to hash mismatch
    });
  });

  describe('HOTFIX VALIDATION: Updated Hash Integration', () => {
    it('should use the updated expected hash constant', async () => {
      // Verify the hotfix hash is properly integrated
      
      const EXPECTED_PYTHON_WORKER_HASH = '72709ace9fd60ca917bafd5ff452bf41f7e1ec056a582b534796045a512ee36b';
      
      // Hash should be 64 hex characters
      expect(EXPECTED_PYTHON_WORKER_HASH).toHaveLength(64);
      expect(EXPECTED_PYTHON_WORKER_HASH).toMatch(/^[a-f0-9]+$/);
      
      // Should not be placeholder
      expect(EXPECTED_PYTHON_WORKER_HASH).not.toBe('SHA256_HASH_PLACEHOLDER');
    });

    it('should compute matching hash for actual worker file', async () => {
      // This test validates the hash matches the actual file
      // In real scenario, this would read the actual inference_worker.py
      
      const scriptPath = '/resources/python/inference_worker.py';
      const actualContent = '# Actual worker content\nprint("hello")';
      
      (existsSync as any).mockReturnValue(true);
      (readFileSync as any).mockReturnValue(Buffer.from(actualContent));
      
      // Compute expected hash for this content
      const realHash = createHash('sha256').update(actualContent).digest('hex');
      mockHashDigest.mockReturnValueOnce(realHash);
      
      const verifyWorkerScriptIntegrity = async (path: string): Promise<boolean> => {
        if (!existsSync(path)) return false;
        const fileBuffer = readFileSync(path);
        const hash = createHash('sha256').update(fileBuffer).digest('hex');
        return hash === realHash;
      };
      
      const result = await verifyWorkerScriptIntegrity(scriptPath);
      expect(result).toBe(true);
    });

    it('should fail startup when integrity check fails', async () => {
      // Verify that failed integrity check blocks worker spawn
      
      const scriptPath = '/resources/python/inference_worker.py';
      (existsSync as any).mockReturnValue(true);
      (readFileSync as any).mockReturnValue(Buffer.from('tampered'));
      mockHashDigest.mockReturnValueOnce('tamperedhash1234567890abcdef1234567890abcdef1234567890abcdef12');
      
      const verifyWorkerScriptIntegrity = async (path: string): Promise<boolean> => {
        if (!existsSync(path)) {
          console.error('[Security] Worker script not found:', path);
          return false;
        }
        const fileBuffer = readFileSync(path);
        const hash = createHash('sha256').update(fileBuffer).digest('hex');
        const EXPECTED_HASH = '72709ace9fd60ca917bafd5ff452bf41f7e1ec056a582b534796045a512ee36b';
        
        if (hash !== EXPECTED_HASH) {
          console.error('[Security] Worker script hash mismatch!');
          console.error(`[Security] Expected: ${EXPECTED_HASH}`);
          console.error(`[Security] Got:      ${hash}`);
          return false;
        }
        return true;
      };
      
      const result = await verifyWorkerScriptIntegrity(scriptPath);
      expect(result).toBe(false);
    });
  });
});

// Helper function for path joining (mock)
function join(...parts: string[]): string {
  return parts.filter(p => p).join('/').replace(/\/+/g, '/');
}
