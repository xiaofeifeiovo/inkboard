/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // Relative base so the PWA can be hosted from any sub-path (GitHub Pages, intranet, file servers).
  base: './',
  build: {
    target: 'es2022',
    sourcemap: true,
  },
  server: {
    // Allow testing on an iPad / Android tablet on the same network.
    host: true,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
