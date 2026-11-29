import { createWorker, OEM, type Worker } from "tesseract.js";

/**
 * OCR entirely in the browser with Tesseract.js — free, no API key, no
 * backend. The worker script, the OCR engine and the English language data
 * are all bundled in /public/tesseract/, so after the first load the app
 * works offline: nothing is uploaded anywhere.
 *
 * A single worker is created lazily and reused for every image.
 */

let workerPromise: Promise<Worker> | null = null;

function getWorker(onProgress?: (status: string, progress: number) => void): Promise<Worker> {
  if (!workerPromise) {
    workerPromise = createWorker("eng", OEM.LSTM_ONLY, {
      workerPath: "/tesseract/worker.min.js",
      langPath: "/tesseract",
      corePath: "/tesseract",
      logger: (m) => {
        if (onProgress && m.status) onProgress(m.status, typeof m.progress === "number" ? m.progress : 0);
      },
      errorHandler: () => {
        // A failed worker must not poison later attempts.
        workerPromise = null;
      },
    });
  }
  return workerPromise;
}

/** Upscale + greyscale the image before OCR: small receipt print reads far better at ~2000px. */
function prepareImage(dataUrl: string): Promise<HTMLCanvasElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    // Cloud images come from Supabase Storage (another origin) — ask for
    // CORS so the canvas stays readable for OCR.
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const scale = Math.min(2.5, 2200 / Math.max(img.naturalWidth, img.naturalHeight, 1));
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        reject(new Error("This browser can't prepare images for reading."));
        return;
      }
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      // Greyscale + a light contrast lift, which helps faint receipts.
      const data = ctx.getImageData(0, 0, w, h);
      const px = data.data;
      for (let i = 0; i < px.length; i += 4) {
        const g = 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
        const v = Math.max(0, Math.min(255, (g - 128) * 1.15 + 128));
        px[i] = v;
        px[i + 1] = v;
        px[i + 2] = v;
      }
      ctx.putImageData(data, 0, 0);
      resolve(canvas);
    };
    img.onerror = () => reject(new Error("Could not read that image."));
    img.src = dataUrl;
  });
}

export interface OcrResult {
  text: string;
  /** Mean word confidence, 0–100. */
  meanConfidence: number;
  /** Per-word confidences, for flagging shaky lines. */
  words: { text: string; confidence: number }[];
}

/** Read the text out of an image data URL. Throws on failure. */
export async function runOcr(
  dataUrl: string,
  onProgress?: (status: string, progress: number) => void
): Promise<OcrResult> {
  const worker = await getWorker(onProgress);
  const canvas = await prepareImage(dataUrl);
  const { data } = await worker.recognize(canvas, {}, { blocks: true });
  const words: { text: string; confidence: number }[] = [];
  for (const b of data.blocks ?? []) {
    for (const p of b.paragraphs ?? []) {
      for (const l of p.lines ?? []) {
        for (const w of l.words ?? []) words.push({ text: w.text, confidence: w.confidence });
      }
    }
  }
  const mean =
    words.length > 0
      ? Math.round(words.reduce((s, w) => s + w.confidence, 0) / words.length)
      : Math.round(data.confidence ?? 0);
  return { text: data.text ?? "", meanConfidence: mean, words };
}
