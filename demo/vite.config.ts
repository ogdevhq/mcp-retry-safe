import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  // Relative asset paths, so the build works under a GitHub Pages subpath.
  base: './',
  resolve: {
    alias: {
      'node:crypto': fileURLToPath(new URL('./src/crypto-shim.ts', import.meta.url)),
    },
    conditions: ['browser'],
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
  },
  server: { port: 5191, strictPort: true },
  preview: { port: 5191, strictPort: true },
});
