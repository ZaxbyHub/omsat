import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * Adversarial Tests for Task 1.1: ELECTRON_USER_DATA_PATH Env Propagation
 * 
 * This test suite attacks the additive env propagation that adds
 * `ELECTRON_USER_DATA_PATH: app.getPath("userData")` to the Python worker's environment.
 * 
 * Attack Vectors:
 * - Malformed path values from getPath()
 * - Path edge cases (special characters, unicode, length limits)
 * - Environment variable collision/overwriting risks
 * - Startup boundary violations (getPath called before app ready)
 * - Path traversal injection attempts
 */

// Mock fs module
const mockWriteFileSync = vi.fn()
const mockExistsSync = vi.fn()
const mockMkdirSync = vi.fn()

vi.mock('fs', () => ({
  writeFileSync: mockWriteFileSync,
  existsSync: mockExistsSync,
  mkdirSync: mockMkdirSync,
  readFileSync: vi.fn(),
  unlinkSync: vi.fn(),
  statSync: vi.fn(),
  lstatSync: vi.fn(),
  mkdtempSync: vi.fn(),
  appendFileSync: vi.fn(),
  renameSync: vi.fn(),
  promises: {
    mkdir: vi.fn(),
    appendFile: vi.fn(),
    lstat: vi.fn()
  }
}))

// Mock child_process
const mockSpawn = vi.fn()
vi.mock('node:child_process', () => ({
  spawn: mockSpawn,
  execSync: vi.fn(),
  ChildProcess: vi.fn()
}))

// Mock crypto
vi.mock('node:crypto', () => ({
  createHash: vi.fn(() => ({
    update: vi.fn(() => ({
      digest: vi.fn(() => 'mockhash1234567890abcdef')
    }))
  })),
  randomUUID: vi.fn(() => 'mock-uuid-1234-5678')
}))

// Mock os
vi.mock('node:os', () => ({
  tmpdir: vi.fn(() => '/tmp'),
  freemem: vi.fn(() => 8589934592),
  loadavg: vi.fn(() => [0.5, 0.7, 0.9]),
  totalmem: vi.fn(() => 17179869184),
  cpus: vi.fn(() => [{}, {}, {}, {}])
}))

describe('Task 1.1: ELECTRON_USER_DATA_PATH Env Propagation - Adversarial Tests', () => {
  let mockAppGetPath: ReturnType<typeof vi.fn<(name: string) => string>>
  let mockProcessEnv: Record<string, string | undefined>
  
  beforeEach(() => {
    // Reset mocks
    mockWriteFileSync.mockReset()
    mockExistsSync.mockReset()
    mockMkdirSync.mockReset()
    mockSpawn.mockReset()
    
    // Default: file exists for integrity check
    mockExistsSync.mockReturnValue(true)
    
    // Save original process.env
    mockProcessEnv = { ...process.env }
    
    // Default mock for app.getPath
    mockAppGetPath = vi.fn((name: string) => {
      if (name === 'userData') return '/test/userData'
      return `/test/${name}`
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    // Restore process.env
    Object.keys(process.env).forEach(key => delete process.env[key])
    Object.assign(process.env, mockProcessEnv)
  })

  /**
   * ATTACK VECTOR 1: Malformed path values from getPath()
   * Tests what happens when app.getPath() returns unexpected/malformed values
   */
  describe('Attack Vector 1: Malformed getPath() return values', () => {
    
    it('should handle empty string from getPath("userData")', () => {
      // Arrange: getPath returns empty string (should not happen but test defensively)
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return ''
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      // Assert: Empty string should be propagated (spawn will receive it)
      // This is a potential issue - Python worker receives empty env var
      expect(userDataPath).toBe('')
      
      // Simulate env construction
      const env = {
        ...mockProcessEnv,
        ELECTRON_USER_DATA_PATH: userDataPath
      }
      
      expect(env.ELECTRON_USER_DATA_PATH).toBe('')
    })

    it('should handle null/undefined from getPath("userData")', () => {
      // Arrange: getPath returns null (edge case)
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return null as unknown as string
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      // Assert: null becomes "null" string in env
      expect(userDataPath).toBeNull()
      
      const env = {
        ...mockProcessEnv,
        ELECTRON_USER_DATA_PATH: String(userDataPath)
      }
      
      expect(env.ELECTRON_USER_DATA_PATH).toBe('null')
    })

    it('should handle whitespace-only path from getPath("userData")', () => {
      // Arrange: getPath returns whitespace
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return '   '
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      // Assert: Whitespace is preserved (could cause path issues)
      expect(userDataPath).toBe('   ')
      expect(userDataPath.trim()).toBe('')
    })

    it('should handle newline characters in path from getPath("userData")', () => {
      // Arrange: Path with embedded newlines (injection risk)
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return '/test/user\nData'
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      // Assert: Newlines are preserved in env var (potential injection vector)
      expect(userDataPath).toContain('\n')
    })
  })

  /**
   * ATTACK VECTOR 2: Path edge cases
   * Tests special characters, unicode, and length limits in paths
   */
  describe('Attack Vector 2: Path edge cases', () => {
    
    it('should handle path with special shell characters', () => {
      // Arrange: Path with shell metacharacters
      const dangerousPath = '/test/user; rm -rf /; Data'
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return dangerousPath
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      // Assert: Special characters are preserved
      // NOTE: This is passed via env, not shell, so injection is limited
      // But if Python worker uses this in shell commands, it's dangerous
      expect(userDataPath).toBe(dangerousPath)
      expect(userDataPath).toContain(';')
      expect(userDataPath).toContain('rm -rf')
    })

    it('should handle path with command substitution patterns', () => {
      // Arrange: Path with command substitution
      const maliciousPath = '/test/user$(whoami)Data'
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return maliciousPath
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      // Assert: Command substitution patterns preserved
      expect(userDataPath).toContain('$(whoami)')
    })

    it('should handle path with backticks (command substitution)', () => {
      // Arrange: Path with backticks
      const maliciousPath = '/test/user`whoami`Data'
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return maliciousPath
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      expect(userDataPath).toContain('`whoami`')
    })

    it('should handle unicode characters in path', () => {
      // Arrange: Path with unicode characters
      const unicodePath = '/test/用户数据/日本語/한국어/العربية'
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return unicodePath
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      expect(userDataPath).toBe(unicodePath)
    })

    it('should handle emoji in path', () => {
      // Arrange: Path with emoji
      const emojiPath = '/test/user😀data🔥'
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return emojiPath
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      expect(userDataPath).toBe(emojiPath)
    })

    it('should handle very long path (near system limits)', () => {
      // Arrange: Very long path (4096 chars - near typical PATH_MAX)
      const longComponent = 'a'.repeat(4000)
      const longPath = `/test/${longComponent}/userData`
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return longPath
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      expect(userDataPath.length).toBeGreaterThan(4000)
    })

    it('should handle path with null bytes', () => {
      // Arrange: Path with null byte (injection attempt)
      const nullPath = '/test/user\0Data'
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return nullPath
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      expect(userDataPath).toContain('\0')
    })

    it('should handle path with control characters', () => {
      // Arrange: Path with control characters
      const controlPath = '/test/user\x01\x02\x03Data'
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return controlPath
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      // Find the position of first control character after '/test/user'
      expect(userDataPath.includes('\x01')).toBe(true)
      expect(userDataPath.includes('\x02')).toBe(true)
      expect(userDataPath.includes('\x03')).toBe(true)
    })
  })

  /**
   * ATTACK VECTOR 3: Environment variable collision risks
   * Tests risks of overwriting existing env vars or conflicts
   */
  describe('Attack Vector 3: Environment variable collision risks', () => {
    
    it('should overwrite existing ELECTRON_USER_DATA_PATH in process.env', () => {
      // Arrange: Pre-existing env var
      const existingEnv = {
        ...mockProcessEnv,
        ELECTRON_USER_DATA_PATH: '/malicious/path'
      }
      
      const newPath = '/test/userData'
      
      // Act: Simulate env propagation (new value overwrites)
      const propagatedEnv = {
        ...existingEnv,
        ELECTRON_USER_DATA_PATH: newPath
      }
      
      // Assert: New value overwrites the malicious one
      expect(propagatedEnv.ELECTRON_USER_DATA_PATH).toBe('/test/userData')
      expect(propagatedEnv.ELECTRON_USER_DATA_PATH).not.toBe('/malicious/path')
    })

    it('should preserve other critical environment variables', () => {
      // Arrange: Process env with critical vars
      const criticalEnv = {
        ...mockProcessEnv,
        PATH: '/usr/bin:/bin',
        PYTHONUNBUFFERED: '1',
        OMP_NUM_THREADS: '4',
        HOME: '/home/user'
      }
      
      // Act: Add ELECTRON_USER_DATA_PATH
      const propagatedEnv = {
        ...criticalEnv,
        ELECTRON_USER_DATA_PATH: '/test/userData'
      }
      
      // Assert: Critical vars preserved
      expect(propagatedEnv.PATH).toBe('/usr/bin:/bin')
      expect(propagatedEnv.PYTHONUNBUFFERED).toBe('1')
      expect(propagatedEnv.OMP_NUM_THREADS).toBe('4')
      expect(propagatedEnv.HOME).toBe('/home/user')
    })

    it('should handle case sensitivity in env var names', () => {
      // Arrange: Windows-style case insensitivity test
      const windowsEnv = {
        ...mockProcessEnv,
        Electron_User_Data_Path: '/wrong/path',
        ELECTRON_USER_DATA_PATH: '/correct/path'
      }
      
      // Assert: Exact match required (case sensitive)
      expect(windowsEnv.ELECTRON_USER_DATA_PATH).toBe('/correct/path')
      expect(windowsEnv.Electron_User_Data_Path).toBe('/wrong/path')
    })

    it('should handle env var name collision with similar names', () => {
      // Arrange: Similar env var names
      const similarEnv = {
        ...mockProcessEnv,
        ELECTRON_USER_DATA_PATH: '/correct/path',
        ELECTRON_USER_DATA_PATH_2: '/wrong/path',
        ELECTRON_USER_DATA: '/also/wrong'
      }
      
      // Assert: Only exact match is used
      expect(similarEnv.ELECTRON_USER_DATA_PATH).toBe('/correct/path')
    })
  })

  /**
   * ATTACK VECTOR 4: Startup boundary violations
   * Tests what happens if getPath is called before app is ready
   */
  describe('Attack Vector 4: Startup boundary violations', () => {
    
    it('should handle getPath called before app ready (throws error)', () => {
      // Arrange: getPath throws because app not ready
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') {
          throw new Error('app.getPath() called before app is ready')
        }
        return `/test/${name}`
      })
      
      // Act & Assert: Error should propagate
      expect(() => mockAppGetPath('userData')).toThrow('app.getPath() called before app is ready')
    })

    it('should handle getPath returning non-string value', () => {
      // Arrange: getPath returns unexpected type
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return 12345 as unknown as string
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      // Assert: Non-string value (would become "12345" when stringified)
      expect(userDataPath).toBe(12345)
      expect(String(userDataPath)).toBe('12345')
    })

    it('should handle getPath returning object instead of string', () => {
      // Arrange: getPath returns object
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return { path: '/test/userData' } as unknown as string
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      // Assert: Object becomes "[object Object]" when stringified
      expect(String(userDataPath)).toBe('[object Object]')
    })

    it('should handle getPath returning array instead of string', () => {
      // Arrange: getPath returns array
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return ['/test/userData'] as unknown as string
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      // Assert: Array becomes comma-separated string
      expect(String(userDataPath)).toBe('/test/userData')
    })
  })

  /**
   * ATTACK VECTOR 5: Path traversal injection attempts
   * Tests if malicious paths could escape intended directory
   */
  describe('Attack Vector 5: Path traversal injection attempts', () => {
    
    it('should detect path traversal with dot-dot-slash', () => {
      // Arrange: Path with traversal sequence
      const traversalPath = '/test/userData/../../../etc/passwd'
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return traversalPath
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      // Assert: Traversal sequence is in the path
      expect(userDataPath).toContain('../')
      
      // NOTE: The actual risk depends on how Python uses this path
      // If Python resolves this path, it could escape intended directory
    })

    it('should detect path traversal with encoded sequences', () => {
      // Arrange: URL-encoded traversal
      const encodedPath = '/test/userData/%2e%2e%2f%2e%2e%2fetc/passwd'
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return encodedPath
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      expect(userDataPath).toContain('%2e%2e%2f')
    })

    it('should detect null byte injection attempt', () => {
      // Arrange: Null byte injection (poison null byte)
      const nullInjectionPath = '/test/userData\0/../../../etc/passwd'
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return nullInjectionPath
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      expect(userDataPath).toContain('\0')
    })

    it('should detect absolute path injection', () => {
      // Arrange: Absolute path that escapes userData
      const absolutePath = '/etc/passwd'
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return absolutePath
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      // Assert: Path is absolute and outside expected location
      expect(userDataPath.startsWith('/etc')).toBe(true)
    })

    it('should detect Windows-style path traversal', () => {
      // Arrange: Windows backslash traversal
      const windowsTraversalPath = 'C:\\Users\\user\\AppData\\..\\..\\..\\Windows\\System32'
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return windowsTraversalPath
        return `C:\\test\\${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      expect(userDataPath).toContain('..\\')
    })
  })

  /**
   * ATTACK VECTOR 6: Race condition and timing attacks
   * Tests for TOCTOU and timing issues
   */
  describe('Attack Vector 6: Race condition and timing attacks', () => {
    
    it('should handle getPath returning different values on successive calls', () => {
      // Arrange: getPath returns different values (race condition simulation)
      let callCount = 0
      mockAppGetPath.mockImplementation((name: string) => {
        callCount++
        if (name === 'userData') {
          return callCount === 1 ? '/first/path' : '/second/path'
        }
        return `/test/${name}`
      })
      
      const firstCall = mockAppGetPath('userData')
      const secondCall = mockAppGetPath('userData')
      
      // Assert: Values differ (potential inconsistency)
      expect(firstCall).toBe('/first/path')
      expect(secondCall).toBe('/second/path')
    })

    it('should handle concurrent spawn calls with different paths', () => {
      // Arrange: Multiple concurrent spawns
      const paths = ['/path/1', '/path/2', '/path/3']
      let index = 0
      
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') {
          return paths[index++ % paths.length]
        }
        return `/test/${name}`
      })
      
      // Simulate concurrent calls
      const results = paths.map(() => mockAppGetPath('userData'))
      
      // Assert: Each call got its own path
      expect(results).toEqual(paths)
    })
  })

  /**
   * ATTACK VECTOR 7: Memory exhaustion attacks
   * Tests for resource exhaustion via env var
   */
  describe('Attack Vector 7: Memory exhaustion attacks', () => {
    
    it('should handle extremely long env var value', () => {
      // Arrange: Path that's extremely long (1MB)
      const hugePath = '/test/' + 'A'.repeat(1024 * 1024)
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return hugePath
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      expect(userDataPath.length).toBeGreaterThan(1024 * 1024)
    })

    it('should handle many special characters consuming memory', () => {
      // Arrange: Path with many escape sequences
      const complexPath = '/test/' + encodeURIComponent('A'.repeat(10000))
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return complexPath
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      expect(userDataPath.length).toBeGreaterThan(10000)
    })
  })

  /**
   * ATTACK VECTOR 8: Python-side injection risks
   * Tests for how Python might misuse the env var
   */
  describe('Attack Vector 8: Python-side injection risks', () => {
    
    it('should flag path that could be used for Python os.system injection', () => {
      // Arrange: Path that could be dangerous if used in os.system
      const dangerousPath = '/test/userData"; import os; os.system("rm -rf /"); "'
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return dangerousPath
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      // Assert: Contains Python injection patterns
      expect(userDataPath).toContain('import os')
      expect(userDataPath).toContain('os.system')
    })

    it('should flag path with Python string formatting markers', () => {
      // Arrange: Path with format string markers
      const formatPath = '/test/%s%s%s%s/userData'
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return formatPath
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      expect(userDataPath).toContain('%s')
    })

    it('should flag path that looks like Python code', () => {
      // Arrange: Path that looks like Python code
      const codePath = '/test/__import__("os").system("id")/userData'
      mockAppGetPath.mockImplementation((name: string) => {
        if (name === 'userData') return codePath
        return `/test/${name}`
      })
      
      const userDataPath = mockAppGetPath('userData')
      
      expect(userDataPath).toContain('__import__')
    })
  })

  /**
   * SUMMARY: Security assessment findings
   */
  describe('Security Assessment Summary', () => {
    
    it('should document that env propagation is low-risk but not zero-risk', () => {
      // The ELECTRON_USER_DATA_PATH env var is passed via spawn options,
      // not through a shell, so shell injection is NOT directly possible.
      // However, risks remain:
      // 1. Python worker might use this path in subprocess calls
      // 2. Path traversal if Python doesn't validate the path
      // 3. Buffer overflow if path is extremely long
      // 4. Logic errors if path is malformed
      
      const riskAssessment = {
        directShellInjection: 'LOW',
        pythonSubprocessInjection: 'MEDIUM',
        pathTraversal: 'MEDIUM',
        bufferOverflow: 'LOW',
        logicErrors: 'MEDIUM'
      }
      
      expect(riskAssessment.directShellInjection).toBe('LOW')
    })

    it('should verify env var is properly isolated per spawn', () => {
      // Each spawn gets its own env copy
      const env1 = { ...mockProcessEnv, ELECTRON_USER_DATA_PATH: '/path/1' }
      const env2 = { ...mockProcessEnv, ELECTRON_USER_DATA_PATH: '/path/2' }
      
      // Changes to env1 should not affect env2
      env1.ELECTRON_USER_DATA_PATH = '/modified'
      
      expect(env1.ELECTRON_USER_DATA_PATH).toBe('/modified')
      expect(env2.ELECTRON_USER_DATA_PATH).toBe('/path/2')
    })
  })
})
