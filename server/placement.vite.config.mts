import { defineConfig } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Bundles the Map's placement logic for the command line. Runs after the web
// build and leaves everything else in dist/ alone.
const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: here,
  publicDir: false,
  build: {
    outDir: path.join(here, 'dist'),
    emptyOutDir: false,
    minify: false,
    target: 'node20',
    lib: {
      entry: path.join(here, '..', 'src', 'lib', 'map-placement.ts'),
      formats: ['es'],
      fileName: () => 'map-placement.mjs',
    },
  },
});
