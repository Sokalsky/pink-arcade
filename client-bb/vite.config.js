import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  base: '/bugger/',
  build: {
    outDir: '../public/bugger',
    emptyOutDir: true,
  },
})
