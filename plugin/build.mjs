// Builds the ready-to-load plugin folder, dist/plugin/: the panel (the page's React code, built
// by Vite), the worker (bundled with the repository's own code it uses), the manifest with the
// package's version, and the plugin's own tests (`orca plugin test`).
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const out = here('../dist/plugin');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
  configFile: false,
  logLevel: 'warn',
  root: here('./panel'),
  base: './',
  build: {
    outDir: `${out}/panel`,
    emptyOutDir: true,
    // Orca's frames load the plugin's own files only: no inline data, no network.
    assetsInlineLimit: 0,
    sourcemap: false,
    // Orca's Chromium and today's browsers preload modules themselves.
    modulePreload: { polyfill: false },
    // The panel in Orca, and the browser page the worker serves when the settings have it.
    rollupOptions: {
      input: { index: here('./panel/index.html'), browser: here('./panel/browser.html') },
    },
  },
});

await build({
  configFile: false,
  logLevel: 'warn',
  build: {
    ssr: here('./worker.ts'),
    outDir: out,
    emptyOutDir: false,
    target: 'node22',
    sourcemap: false,
    minify: false,
    rollupOptions: { output: { format: 'es', entryFileNames: 'worker.js' } },
  },
  ssr: { noExternal: true, target: 'node' },
});

// Orca's worker runs on Orca's own Node, which cannot load the store's native SQLite module:
// the worker reaches the store only through the `cockpit` command. Fail the build if anything
// that opens the store got bundled in.
const worker = readFileSync(`${out}/worker.js`, 'utf8');
if (worker.includes('better-sqlite3')) {
  throw new Error('the worker bundle includes better-sqlite3: it must not open the store itself');
}

// Orca serves plugin files from its own scheme; a `crossorigin` request there would need CORS
// headers nobody promised, so drop the attribute Vite adds.
const html = `${out}/panel/index.html`;
writeFileSync(html, readFileSync(html, 'utf8').replaceAll(' crossorigin', ''));

const pkg = JSON.parse(readFileSync(here('../package.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(here('./orca-plugin.json'), 'utf8'));
writeFileSync(
  `${out}/orca-plugin.json`,
  `${JSON.stringify({ ...manifest, version: pkg.version }, null, 2)}\n`,
);
cpSync(here('./test'), `${out}/test`, { recursive: true });
console.log(`built ${out}`);
