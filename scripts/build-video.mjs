// Construit public/vendor/video/ (bibliothèque vidéo du navigateur, chargée seulement quand on en a besoin).
// Une seule fois, ou pour changer de version :
//   npm i --no-save esbuild mediabunny@1.66.6 @mediabunny/aac-encoder@1.66.6 && node scripts/build-video.mjs
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const out = path.join(root, 'public/vendor/video');
fs.rmSync(out, { recursive: true, force: true });
await build({
  entryPoints: { mediabunny: path.join(root, 'scripts/video-src/lib.js') },
  bundle: true, splitting: true, format: 'esm', minify: true, target: 'es2022', platform: 'browser',
  outdir: out, chunkNames: 'chunk-[hash]',
  external: ['worker_threads', 'node:*'],
  legalComments: 'eof',
  logLevel: 'info',
});
console.log('OK →', out);
