import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const host = process.env.HOST ?? '100.83.183.86';
const port = Number(process.env.PORT ?? 8188);
const api = `http://127.0.0.1:${process.env.API_PORT ?? 8787}`;

export default defineConfig({
  root: 'web',
  plugins: [react()],
  server: {
    host,
    port,
    strictPort: true,
    hmr: { host, port },
    proxy: { '/api': api, '/prototype': api },
  },
  // MapLibre 6 resolves its worker relative to import.meta.url; pre-bundling would move the module away from it.
  optimizeDeps: { exclude: ['maplibre-gl'] },
  build: { outDir: '../dist', emptyOutDir: true },
});
