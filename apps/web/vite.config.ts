import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In dev, proxy API/WS to a local hub so the UI is same-origin.
const hub = process.env.HUB_URL ?? 'http://localhost:8787';
export default defineConfig({
  plugins: [react()],
  base: './',
  server: {
    port: 5173,
    proxy: {
      '/api': hub,
      '/ws': { target: hub.replace(/^http/, 'ws'), ws: true },
    },
  },
});
