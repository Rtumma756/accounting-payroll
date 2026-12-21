import { isoLocalDate, uid } from "./types";

/**
 * Client-side image handling for bill / invoice attachments.
 *
 * Photos from a phone camera are often 3–12 MB. Everything in this app
 * lives in localStorage (~5 MB per origin), so every image is downscaled
 * in the browser before it is stored: max 1200px on the long edge, saved
 * as a JPEG at quality 0.8. A downscaled photo is typically 100–400 KB.
 */

export const ATTACH_MAX_DIMENSION = 1200;
export const ATTACH_JPEG_QUALITY = 0.8;
/** Warn / refuse an image whose downscaled data URL is still this big. */
export const ATTACH_MAX_DATA_URL_BYTES = 900 * 1024;

/** Scale (w, h) down so the long edge is at most `max`, keeping aspect. */
export function scaledDimensions(
  width: number,
  height: number,
  max: number = ATTACH_MAX_DIMENSION
): { width: number; height: number } {
  const scale = Math.min(1, max / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Approximate byte size of a base64 data URL (4 base64 chars ≈ 3 bytes). */
export function dataUrlBytes(dataUrl: string): number {
  const comma = dataUrl.indexOf(",");
  const b64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  return Math.floor((b64.length * 3) / 4);
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function loadBitmap(file: File): Promise<ImageBitmap | HTMLImageElement> {
  // createImageBitmap is supported in all modern browsers (incl. iOS 15+).
  if (typeof createImageBitmap === "function") return createImageBitmap(file);
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not read that image file."));
    };
    img.src = url;
  });
}

function bitmapToJpeg(
  bitmap: ImageBitmap | HTMLImageElement,
  width: number,
  height: number,
  quality: number
): Promise<string> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      reject(new Error("This browser can't process images."));
      return;
    }
    // JPEG has no transparency — paint white behind PNGs with alpha.
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error("Could not convert that image."));
          return;
        }
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error("Could not save that image."));
        reader.readAsDataURL(blob);
      },
      "image/jpeg",
      quality
    );
  });
}

export type ProcessedImage =
  | { ok: true; dataUrl: string }
  | { ok: false; error: string };

/**
 * Downscale an image file for storage. Returns the JPEG data URL, or an
 * error message when the image is still too large even after a second,
 * smaller pass — the caller should show that message and not save it.
 */
export async function processImageFile(file: File): Promise<ProcessedImage> {
  if (!file.type.startsWith("image/")) {
    return { ok: false, error: `"${file.name}" is not an image file.` };
  }
  let bitmap: ImageBitmap | HTMLImageElement;
  try {
    bitmap = await loadBitmap(file);
  } catch {
    return { ok: false, error: `Could not read "${file.name}". Try a different photo.` };
  }
  try {
    const w = bitmap.width;
    const h = bitmap.height;
    const first = scaledDimensions(w, h, ATTACH_MAX_DIMENSION);
    let dataUrl = await bitmapToJpeg(bitmap, first.width, first.height, ATTACH_JPEG_QUALITY);
    if (dataUrlBytes(dataUrl) > ATTACH_MAX_DATA_URL_BYTES) {
      // Very detailed photo (e.g. a dense receipt scan) — try smaller + lower quality.
      const second = scaledDimensions(w, h, 900);
      dataUrl = await bitmapToJpeg(bitmap, second.width, second.height, 0.6);
    }
    if (dataUrlBytes(dataUrl) > ATTACH_MAX_DATA_URL_BYTES) {
      return {
        ok: false,
        error: `"${file.name}" is still too large to save (${formatBytes(dataUrlBytes(dataUrl))} after shrinking). Try a photo with less detail, or remove some attached images first.`,
      };
    }
    return { ok: true, dataUrl };
  } catch {
    return { ok: false, error: `Could not process "${file.name}". Try a different photo.` };
  } finally {
    if (typeof (bitmap as ImageBitmap).close === "function") (bitmap as ImageBitmap).close();
  }
}

/** Build an Attachment record from a processed image. */
export function makeAttachment(name: string, dataUrl: string) {
  return {
    id: uid("att"),
    name,
    dataUrl,
    addedAt: isoLocalDate(new Date()),
  };
}
