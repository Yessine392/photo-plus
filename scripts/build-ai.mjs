// Construit les fichiers de l'analyse sur l'appareil (recherche par contenu et visages) dans public/vendor/ai/.
// Une seule fois, ou pour changer de version :
//   npm i --no-save esbuild @huggingface/transformers@4.3.2 @vladmandic/face-api@1.7.15 && node scripts/build-ai.mjs
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const out = path.join(root, 'public/vendor/ai');
fs.mkdirSync(path.join(out, 'face-model'), { recursive: true });

await build({
  entryPoints: [path.join(root, 'scripts/ai-src/clip-worker.js')],
  bundle: true, format: 'esm', minify: true, target: 'es2022', platform: 'browser',
  outfile: path.join(out, 'clip-worker.js'),
  // moteur ONNX « WebAssembly seul » : le fichier .wasm est servi à part depuis /vendor/ai/
  alias: { 'onnxruntime-web/webgpu': 'onnxruntime-web/wasm' },
  conditions: ['onnxruntime-web-use-extern-wasm'],
  legalComments: 'none',
  logLevel: 'info',
});

const nm = (p) => path.join(root, 'node_modules', p);
for (const f of ['ort-wasm-simd-threaded.wasm', 'ort-wasm-simd-threaded.mjs']) fs.copyFileSync(nm(`onnxruntime-web/dist/${f}`), path.join(out, f));
fs.copyFileSync(nm('@vladmandic/face-api/dist/face-api.esm.js'), path.join(out, 'face-api.esm.js'));
for (const m of ['ssd_mobilenetv1_model', 'face_landmark_68_model', 'face_recognition_model']) {
  for (const ext of ['-weights_manifest.json', '.bin']) fs.copyFileSync(nm(`@vladmandic/face-api/model/${m}${ext}`), path.join(out, 'face-model', m + ext));
}
console.log('OK →', out);
