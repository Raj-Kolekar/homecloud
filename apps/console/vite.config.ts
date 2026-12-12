import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

declare const process: { env: Record<string, string | undefined> };

// `npm run dev:console` proxies /api to hc-api on :3001 (override with HC_API=http://127.0.0.1:3002).
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { port: 5173, host: '127.0.0.1', proxy: { '/api': { target: process.env.HC_API ?? 'http://127.0.0.1:3001', rewrite: (p) => p.replace(/^\/api/, '') } } },
  build: { outDir: 'dist', sourcemap: false, chunkSizeWarningLimit: 900 },
  // The HEIC decoder worker (~2 MB, WebAssembly inlined) is its own file, loaded only when a HEIC photo is shown.
  worker: { format: 'es' },
});
