import { defineConfig } from 'vite'
import { resolve } from 'path'

// Relative base so the build works on GitHub Pages (/3DSoundViz/), locally, or any static host.
export default defineConfig({
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2020',
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        output: resolve(__dirname, 'output.html')
      },
      output: { manualChunks: { three: ['three'] } }
    }
  },
  server: { port: 5173 }
})
