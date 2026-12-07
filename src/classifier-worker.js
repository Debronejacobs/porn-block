importScripts("vendor/ort.min.js");

ort.env.wasm.wasmPaths = "/vendor/";
ort.env.wasm.numThreads = 1; // avoid oversubscription across workers

let sessionPromise = ort.InferenceSession.create("/vendor/model.onnx", {
  executionProviders: ["wasm"],
});

const INPUT_SIZE = 224;

async function preprocess(bitmap) {
  const canvas = new OffscreenCanvas(INPUT_SIZE, INPUT_SIZE);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0, INPUT_SIZE, INPUT_SIZE);
  bitmap.close();
  const { data } = ctx.getImageData(0, 0, INPUT_SIZE, INPUT_SIZE);
  const float32 = new Float32Array(1 * 3 * INPUT_SIZE * INPUT_SIZE);
  for (let i = 0; i < INPUT_SIZE * INPUT_SIZE; i++) {
    float32[i] = data[i * 4];                                   // R
    float32[INPUT_SIZE * INPUT_SIZE + i] = data[i * 4 + 1];     // G
    float32[2 * INPUT_SIZE * INPUT_SIZE + i] = data[i * 4 + 2]; // B
  }
  return new ort.Tensor("float32", float32, [1, 3, INPUT_SIZE, INPUT_SIZE]);
}

onmessage = async ({ data }) => {
  const { url, dataUrl, reqId } = data;
  try {
    const session = await sessionPromise;
    const target = dataUrl || url;
    const blob = await (await fetch(target, { credentials: "omit" })).blob();
    const bitmap = await createImageBitmap(blob);
    const tensor = await preprocess(bitmap);
    const start = performance.now();
    const output = await session.run({ image: tensor });
    const elapsed = Math.round(performance.now() - start);
    const probs = Array.from(output.probabilities.data); // [NSFL, NSFW, SFW]
    postMessage({ reqId, ok: true, probs, ms: elapsed, source: "worker" });
  } catch (e) {
    postMessage({ reqId, ok: false, unclassifiable: !!e?.unclassifiable, error: String(e?.message || e) });
  }
};