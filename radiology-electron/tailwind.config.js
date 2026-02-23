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
        'text-primary': '#EAEAEA',
        'text-secondary': '#A0A0A0',
        'border-color': '#2A3348'
      }
    }
  },
  plugins: []
}
