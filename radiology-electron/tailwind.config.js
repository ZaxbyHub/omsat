/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    './src/renderer/index.html',
    './src/renderer/src/**/*.{js,ts,jsx,tsx}'
  ],
  theme: {
    extend: {
      colors: {
        background: '#0A0F24',
        surface: '#1A233A',
        primary: '#2A4B8D',
        secondary: '#3E5A8A',
        'accent-record': '#E53935',
        'accent-success': '#43A047',
        'accent-info': '#29B6F6',
        error: '#D32F2F',
        'text-primary': '#EAEAEA',
        'text-secondary': '#A0A0A0',
        'border-color': '#2A3348'
      },
      keyframes: {
        'pulse-record': {
          '0%, 100%': { transform: 'scale(1)', boxShadow: '0 0 0 0 rgba(229, 57, 53, 0.55)' },
          '50%': { transform: 'scale(1.06)', boxShadow: '0 0 0 14px rgba(229, 57, 53, 0)' }
        }
      },
      animation: {
        'pulse-record': 'pulse-record 1.6s ease-in-out infinite'
      },
      boxShadow: {
        'record-active': '0 0 24px rgba(229, 57, 53, 0.45)',
        header: '0 4px 16px rgba(0, 0, 0, 0.35)'
      }
    }
  },
  plugins: []
}
