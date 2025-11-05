// ArcFace embedding via onnxruntime-node with graceful fallbacks
let ort = null;
let sharp = null;
try { ort = require('onnxruntime-node'); } catch {}
try { sharp = require('sharp'); } catch {}

let session = null;
let inputName = null;
let outputName = null;

async function ensureModelLoaded() {
  if (!ort) throw new Error('onnxruntime-node not installed');
  if (session) return session;
  const path = process.env.ARCFACE_ONNX_PATH || require('path').join(__dirname, 'models', 'arcface.onnx');
  session = await ort.InferenceSession.create(path).catch((e) => { throw new Error(`ArcFace model load failed: ${e?.message || e}`); });
  inputName = session.inputNames?.[0] || 'input';
  outputName = session.outputNames?.[0] || 'output';
  return session;
}

function l2Normalize(arr) {
  const norm = Math.sqrt(arr.reduce((s, v) => s + v * v, 0)) || 1;
  return arr.map(v => v / norm);
}

async function preprocessBase64ToTensor(base64) {
  if (!sharp) throw new Error('sharp not installed');
  const buf = Buffer.from(String(base64), 'base64');
  const { data, info } = await sharp(buf)
    .ensureAlpha() // normalize channels
    .removeAlpha() // 3 channels
    .resize(112, 112, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = info.width, h = info.height, c = info.channels; // expect 112x112x3
  if (w !== 112 || h !== 112 || c !== 3) throw new Error('unexpected image shape');
  // HWC -> CHW and normalize
  const chw = new Float32Array(1 * 3 * 112 * 112);
  let idx = 0;
  for (let ch = 0; ch < 3; ch++) {
    for (let y = 0; y < 112; y++) {
      for (let x = 0; x < 112; x++) {
        const hwcIndex = (y * 112 + x) * 3 + ch;
        const px = data[hwcIndex];
        // Normalize to [-1,1] using (x - 127.5)/128 per common ArcFace preprocessing
        chw[idx++] = (px - 127.5) / 128.0;
      }
    }
  }
  return chw;
}

async function computeArcFaceEmbeddingFromBase64(base64) {
  const sess = await ensureModelLoaded();
  const inputTensor = await preprocessBase64ToTensor(base64);
  const feeds = {}; feeds[inputName] = new ort.Tensor('float32', inputTensor, [1, 3, 112, 112]);
  const results = await sess.run(feeds);
  const out = results[outputName] || Object.values(results)[0];
  const arr = Array.from(out.data || []);
  return l2Normalize(arr);
}

module.exports = { computeArcFaceEmbeddingFromBase64 };