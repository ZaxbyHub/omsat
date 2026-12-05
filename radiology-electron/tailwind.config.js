/** @type {import('tailwindcss').Config} */
// Colors, fonts, radii and the z-scale are a bridge onto the Lumen design tokens
// (src/renderer/src/styles/lumen-tokens.css, issue #64). Colors are PLAIN var(--...)
// values: Tailwind 3 cannot apply an alpha modifier (bg-surface/90) or an
// *-opacity-* utility to them and silently emits no rule, so both are banned by
// src/renderer/__tests__/alpha-modifier-ratchet.test.ts. A translucent color is a
// Lumen token of its own (selected, danger-subtle) or component-scoped CSS.
module.exports = {
  content: [
    './src/renderer/index.html',
    './src/renderer/src/**/*.{js,ts,jsx,tsx}'
  ],
  theme: {
    extend: {
      colors: {
        background: 'var(--bg-canvas)',
        surface: 'var(--bg-surface)',
        raised: 'var(--bg-raised)',
        sunken: 'var(--bg-sunken)',
        selected: 'var(--bg-selected)',
        primary: 'var(--accent)',
        'primary-hover': 'var(--accent-hover)',
        'on-primary': 'var(--accent-fg)',
        'accent-record': 'var(--danger)',
        'on-record': 'var(--danger-fg-on-fill)',
        'accent-success': 'var(--success)',
        'accent-info': 'var(--info)',
        error: 'var(--danger)',
        'danger-subtle': 'var(--danger-subtle)',
        'text-primary': 'var(--text-primary)',
        'text-secondary': 'var(--text-secondary)',
        'text-tertiary': 'var(--text-tertiary)',
        'border-color': 'var(--border-subtle)',
        'border-control': 'var(--border-control)'
      },
      fontFamily: {
        sans: ['var(--font-sans)'],
        mono: ['var(--font-mono)']
      },
      borderRadius: {
        control: 'var(--r-control)',
        card: 'var(--r-card)',
        overlay: 'var(--r-overlay)'
      },
      // Lumen stacking contract (ui/ui.css, ui/toast.css): contained 200 < drawer 300 <
      // dialog 1000 < boot 1100 < toast 1200. Dialogs and toasts take their layer from the
      // vendored stylesheets; the app's own layers are the in-page tiers below `contained`
      // and the loading gate AT `contained` (it must stay under the Settings dialog, which
      // holds the restart-engine recovery control). Pinned by c7n-stacking-lumen.test.tsx.
      zIndex: {
        content: '1',
        chrome: '2',
        control: '3',
        contained: '200'
      },
      boxShadow: {
        'record-active': '0 0 24px color-mix(in srgb, var(--danger) 45%, transparent)',
        header: 'var(--shadow-2)'
      }
    }
  },
  plugins: []
}
