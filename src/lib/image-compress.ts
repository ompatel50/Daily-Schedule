/**
 * Client-side photo downscaling for the label scan.
 *
 * A phone photo is 3–12 MB; Vercel refuses request bodies over ~4.5 MB before
 * the function even runs, and the model reads a nutrition panel perfectly well
 * at ~1600 px. So every photo is redrawn onto a canvas at most `maxEdge` px on
 * its long side and re-encoded as JPEG before it leaves the device.
 *
 * iPhone HEIC photos are handled by the browser's own decoder (Safari draws
 * them like any image), and EXIF orientation is honoured: `createImageBitmap`
 * with `imageOrientation: "from-image"` where supported, and modern <img>
 * decoding (which applies it by default) otherwise.
 *
 * Browser-only. Never imported by server code.
 */

export interface CompressOptions {
  /** Longest edge in px after scaling. Smaller images are never upscaled. */
  maxEdge: number;
  /** JPEG quality, 0–1. */
  quality: number;
}

export const MODEL_IMAGE: CompressOptions = { maxEdge: 1600, quality: 0.85 };
/** The copy stored with the food for tracing — legible, not archival. */
export const RECORD_IMAGE: CompressOptions = { maxEdge: 1024, quality: 0.72 };

/** Scaled dimensions that fit `maxEdge`, preserving aspect ratio. Pure — tested. */
export function fitWithin(width: number, height: number, maxEdge: number): { width: number; height: number } {
  const longest = Math.max(width, height);
  if (longest <= maxEdge || longest === 0) return { width, height };
  const scale = maxEdge / longest;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

async function decode(file: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
    } catch {
      // Some engines reject HEIC or the options bag here — fall through to <img>.
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = "async";
    image.src = url;
    await image.decode();
    return { source: image, width: image.naturalWidth, height: image.naturalHeight, close: () => URL.revokeObjectURL(url) };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

export class ImageDecodeError extends Error {
  constructor() {
    super("This photo couldn't be opened. Try another photo, or take it again.");
    this.name = "ImageDecodeError";
  }
}

/** Downscale + re-encode one photo as JPEG. */
export async function compressImage(file: Blob, options: CompressOptions): Promise<Blob> {
  let decoded: Awaited<ReturnType<typeof decode>>;
  try {
    decoded = await decode(file);
  } catch {
    throw new ImageDecodeError();
  }
  try {
    const { width, height } = fitWithin(decoded.width, decoded.height, options.maxEdge);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) throw new ImageDecodeError();
    // A transparent PNG would turn black as JPEG; paint white underneath.
    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, height);
    context.drawImage(decoded.source, 0, 0, width, height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", options.quality));
    if (!blob) throw new ImageDecodeError();
    return blob;
  } finally {
    decoded.close();
  }
}
