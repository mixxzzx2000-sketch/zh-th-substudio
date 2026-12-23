/** @type {import('tailwindcss').Config} */
export default {
  content: [
    './index.html',
    './src/**/*.{js,ts,jsx,tsx}',
  ],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        studio: {
          base: '#06080f',
          ambient: '#0e1526',
          surface: '#121828',
          accent: '#8bbcff',
          muted: '#9caac2',
          text: '#edf3ff',
        },
      },
      fontFamily: {
        sans: [
          '-apple-system',
          'BlinkMacSystemFont',
          '"SF Pro Text"',
          '"Thonburi"',
          '"PingFang SC"',
          '"Noto Sans Thai"',
          'sans-serif',
        ],
      },
      borderRadius: {
        glass: '24px',
      },
      transitionDuration: {
        glass: '420ms',
      },
      transitionTimingFunction: {
        glass: 'cubic-bezier(0.22, 1, 0.36, 1)',
      },
    },
  },
  plugins: [],
};
