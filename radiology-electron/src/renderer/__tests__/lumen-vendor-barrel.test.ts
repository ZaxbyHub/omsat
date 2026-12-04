/**
 * Lumen vendor barrel curation (issue #63, AC2). The trainingapp chat shell (AppShell and
 * friends) and the phase-8 legacy-retirement tooling must not come along with the primitives.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as ui from '../src/ui';

const RENDERER = resolve(__dirname, '..');
const UI_DIR = resolve(RENDERER, 'src/ui');

const SHELL_NAMES = ['AppShell', 'SideNav', 'ProductMark', 'useAppShell', 'DRAWER_MEDIA_QUERY'];
const EXPECTED_PRIMITIVES = [
  'Icon', 'ICON_NAMES', 'Button', 'IconButton', 'Card', 'Section', 'PageHeader', 'EmptyState',
  'KeyValueList', 'Field', 'TextInput', 'PasswordInput', 'Select', 'Switch', 'Checkbox',
  'SegmentedControl', 'RadioCardGroup', 'Combobox', 'Badge', 'StatusPill', 'Banner', 'Skeleton',
  'ProgressBar', 'Kbd', 'ToastProvider', 'useToast', 'Dialog', 'Tooltip', 'Tabs',
];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

describe('lumen vendor barrel', () => {
  const source = readFileSync(join(UI_DIR, 'index.ts'), 'utf8');

  it('index.ts source exports none of the AppShell names or types', () => {
    const names = [...SHELL_NAMES, 'AppShellProps', 'SideNavItem', 'SideNavProps', 'DrawerCloseReason'];
    // Comments may explain the omission; only statements (comment-stripped) are policed.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const n of names) {
      expect(code, `index.ts exports ${n}`).not.toMatch(new RegExp(`\\b${n}\\b`));
    }
    expect(code).not.toMatch(/from\s+['"]\.\/AppShell['"]/);
  });

  it('module namespace lacks the shell names and has the expected primitives', () => {
    const keys = Object.keys(ui);
    for (const n of SHELL_NAMES) expect(keys).not.toContain(n);
    for (const n of EXPECTED_PRIMITIVES) expect(keys, `missing export ${n}`).toContain(n);
  });

  it('no AppShell.tsx or gallery/ under src/ui', () => {
    expect(existsSync(join(UI_DIR, 'AppShell.tsx'))).toBe(false);
    expect(existsSync(join(UI_DIR, 'AppShell.test.tsx'))).toBe(false);
    expect(existsSync(join(UI_DIR, 'gallery'))).toBe(false);
    expect(walk(UI_DIR).filter((f) => /AppShell|[\\/]gallery[\\/]/.test(f))).toEqual([]);
  });

  it('no token-remap / retired-tokens / color-literals file anywhere under src/renderer', () => {
    const all = walk(RENDERER).filter((f) => !/[\\/]node_modules[\\/]/.test(f));
    expect(all.length).toBeGreaterThan(50);
    expect(all.filter((f) => /token-remap|retired-tokens|color-literals|token-ratchet/.test(f))).toEqual([]);
  });
});
