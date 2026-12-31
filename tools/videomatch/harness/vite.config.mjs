// Test harness build (not part of the game): vite build --config tools/videomatch/harness/vite.config.mjs
import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
export default defineConfig({
  root,
  plugins: [viteSingleFile()],
  logLevel: 'warn',
  build: {
    target: 'es2022',
    outDir: process.env.VM_HARNESS_OUT || '/tmp/vm-harness',
    emptyOutDir: true,
    assetsInlineLimit: 100000000,
    chunkSizeWarningLimit: 4000,
  },
});
