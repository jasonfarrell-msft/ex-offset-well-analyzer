import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import express from 'express';

const pdfAssets = fileURLToPath(new URL('./node_modules/pdfjs-dist/', import.meta.url));
function localPdfAssets() {
  let building = false;
  return {
    name: 'local-pdf-assets',
    configResolved(config) { building = config.command === 'build'; },
    configureServer(server) {
      for (const directory of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
        server.middlewares.use(`/pdf-assets/${directory}`, express.static(`${pdfAssets}${directory}`, { dotfiles: 'deny' }));
      }
    },
    async buildStart() {
      if (!building) return;
      for (const directory of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
        for (const file of await readdir(`${pdfAssets}${directory}`)) {
          if (file.startsWith('quickjs')) continue;
          this.emitFile({ type: 'asset', fileName: `pdf-assets/${directory}/${file}`, source: await readFile(`${pdfAssets}${directory}/${file}`) });
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), localPdfAssets()],
  server: { proxy: { '/api': 'http://127.0.0.1:8080' } },
  test: { environment: 'jsdom', include: ['client/**/*.test.jsx'] },
});
