import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    host: '0.0.0.0',
    port: 3000,
    strictPort: true,
    allowedHosts: ['.style.dev', '.agent37.app'],
  },
  build: {
    target: 'es2020',
    chunkSizeWarningLimit: 1600,
  },
});
