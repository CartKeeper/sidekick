import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5199,
    proxy: {
      // Keep the browser's Host (localhost:5199). The API rejects requests whose
      // Origin doesn't match Host, and the shorthand form rewrites Host to :9999.
      '/api': { target: 'http://localhost:9999', changeOrigin: false },
    },
  },
  build: {
    outDir: 'dist',
  },
});
