// Worker « Personnes » : détection et empreinte des visages dans le navigateur (face-api / TensorFlow.js).
// Les photos ne quittent jamais l'appareil ; seules des empreintes moyennes par personne sont enregistrées.
//  { type: 'init' }                         → { type: 'ready', backend }
//  { type: 'image', id, bitmap }            → { type: 'faces', id, faces: [{ box: [x, y, w, h] (0..1), score, d: Float32Array(128) }] }
import * as faceapi from '/vendor/ai/face-api.esm.js';

const MODELS = '/vendor/ai/face-model';
let opts;

async function init() {
  // pas de « window » dans un worker : on décrit l'environnement à la main
  faceapi.env.setEnv({
    Canvas: OffscreenCanvas,
    CanvasRenderingContext2D: OffscreenCanvasRenderingContext2D,
    Image: class {},
    ImageData,
    Video: class {},
    createCanvasElement: () => new OffscreenCanvas(1, 1),
    createImageElement: () => { throw new Error('pas d’image dans un worker'); },
    createVideoElement: () => { throw new Error('pas de vidéo dans un worker'); },
    fetch: self.fetch.bind(self),
    readFile: () => { throw new Error('pas de fichiers'); },
  });
  const tf = faceapi.tf;
  try { await tf.setBackend('webgl'); } catch { await tf.setBackend('cpu'); }
  await tf.ready();
  await Promise.all([
    faceapi.nets.ssdMobilenetv1.loadFromUri(MODELS),
    faceapi.nets.faceLandmark68Net.loadFromUri(MODELS),
    faceapi.nets.faceRecognitionNet.loadFromUri(MODELS),
  ]);
  opts = new faceapi.SsdMobilenetv1Options({ minConfidence: 0.6, maxResults: 20 });
  return tf.getBackend();
}

async function faces(bitmap) {
  const W = bitmap.width; const H = bitmap.height;
  const c = new OffscreenCanvas(W, H);
  const g = c.getContext('2d');
  g.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  const tf = faceapi.tf;
  const t = tf.browser.fromPixels(g.getImageData(0, 0, W, H));
  try {
    const res = await faceapi.detectAllFaces(t, opts).withFaceLandmarks().withFaceDescriptors();
    return res
      .filter((r) => r.detection.box.width >= 28 && r.detection.box.height >= 28) // trop petit pour reconnaître
      .map((r) => {
        const b = r.detection.box;
        return { box: [b.x / W, b.y / H, b.width / W, b.height / H].map((v) => Math.round(Math.max(0, v) * 1000) / 1000), score: r.detection.score, d: r.descriptor };
      });
  } finally {
    t.dispose();
  }
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') self.postMessage({ type: 'ready', backend: await init() });
    if (m.type === 'image') self.postMessage({ type: 'faces', id: m.id, faces: await faces(m.bitmap) });
  } catch (err) {
    self.postMessage({ type: 'error', id: m.id, error: String(err && err.message || err) });
  }
};
