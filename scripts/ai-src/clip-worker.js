// Worker « recherche par contenu » : le modèle CLIP tourne dans le navigateur (aucune photo ne part ailleurs).
// Construit par scripts/build-ai.mjs → public/vendor/ai/clip-worker.js (ne pas modifier le fichier construit).
//  { type: 'init', labels: [prompt anglais…] }      → { type: 'ready' }
//  { type: 'image', id, bitmap: ImageBitmap }         → { type: 'tags', id, scores: Float32Array }
import { AutoTokenizer, CLIPTextModelWithProjection, AutoProcessor, CLIPVisionModelWithProjection, RawImage, env } from '@huggingface/transformers';

const MODEL = 'Xenova/clip-vit-base-patch32';
env.allowLocalModels = false;
env.useBrowserCache = true; // le modèle est gardé par le navigateur : téléchargé une seule fois
env.backends.onnx.wasm.wasmPaths = '/vendor/ai/';
env.backends.onnx.wasm.numThreads = 1;
env.backends.onnx.wasm.proxy = false;

let processor; let vision; let labelEmb; let dim;

function normalize(data, n, d) {
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < d; j++) s += data[i * d + j] ** 2;
    s = Math.sqrt(s) || 1;
    for (let j = 0; j < d; j++) data[i * d + j] /= s;
  }
  return data;
}

const progress = (p) => {
  if (p && p.status === 'progress' && p.total) self.postMessage({ type: 'download', file: p.file, loaded: p.loaded, total: p.total });
};

async function init(labels) {
  const tokenizer = await AutoTokenizer.from_pretrained(MODEL, { progress_callback: progress });
  const text = await CLIPTextModelWithProjection.from_pretrained(MODEL, { dtype: 'q8', device: 'wasm', progress_callback: progress });
  const inputs = tokenizer(labels, { padding: true, truncation: true });
  const { text_embeds: te } = await text(inputs);
  dim = te.dims[1];
  labelEmb = normalize(Float32Array.from(te.data), labels.length, dim);
  await text.dispose?.();
  processor = await AutoProcessor.from_pretrained(MODEL, { progress_callback: progress });
  vision = await CLIPVisionModelWithProjection.from_pretrained(MODEL, { dtype: 'q8', device: 'wasm', progress_callback: progress });
}

async function image(bitmap) {
  const c = new OffscreenCanvas(bitmap.width, bitmap.height);
  const g = c.getContext('2d');
  g.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  const { data, width, height } = g.getImageData(0, 0, c.width, c.height);
  const img = new RawImage(new Uint8ClampedArray(data), width, height, 4).rgb();
  const inputs = await processor(img);
  const { image_embeds: ie } = await vision(inputs);
  const v = normalize(Float32Array.from(ie.data), 1, dim);
  const n = labelEmb.length / dim;
  const scores = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < dim; j++) s += v[j] * labelEmb[i * dim + j];
    scores[i] = s;
  }
  return { scores, emb: v };
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') { await init(m.labels); self.postMessage({ type: 'ready' }); }
    if (m.type === 'image') {
      const { scores } = await image(m.bitmap);
      self.postMessage({ type: 'tags', id: m.id, scores }, [scores.buffer]);
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: m.id, error: String(err && err.message || err) });
  }
};
