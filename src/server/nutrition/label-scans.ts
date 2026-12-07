import "server-only";

import { prisma } from "@/lib/prisma";
import {
  checkFoodDraft,
  draftFromExtraction,
  type DraftFlag,
  type FoodDraft,
} from "@/lib/logic/label-scan";
import {
  extractLabel,
  type ExtractClient,
  type ExtractFailureReason,
  type LabelImage,
  type LabelImageMime,
} from "@/server/nutrition/label-extract";

/**
 * The label-scan request pipeline behind POST /api/nutrition/extract, kept
 * out of the route file so its bounds are unit-testable.
 *
 * Everything the client controls is bounded before it is trusted:
 *  * the request size (Content-Length, then each file's real size),
 *  * the file count — exactly the fields below, nothing else is read,
 *  * the file type — by magic bytes, never by the browser's claimed type.
 *
 * The client already downscales to ~1600 px JPEG (a few hundred KB), so these
 * caps are a fence against a hostile or broken client, not the normal path.
 */

/** Vercel rejects request bodies over ~4.5 MB before the function runs. */
export const MAX_REQUEST_BYTES = 4_400_000;
/** One image sent to the model. A 1600 px JPEG is typically 200–700 KB. */
export const MAX_IMAGE_BYTES = 2_000_000;
/** The stored record copy (~1024 px). */
export const MAX_RECORD_BYTES = 600_000;
/** panel (required) + front (optional) + record (optional). */
export const LABEL_UPLOAD_FIELDS = ["panel", "front", "record"] as const;

/** Abuse fences per user: a burst limit and a daily ceiling (model calls cost money). */
export const EXTRACT_RATE_LIMITS = [
  { scope: "label-extract:min", limit: 6, windowMs: 60_000 },
  { scope: "label-extract:day", limit: 60, windowMs: 86_400_000 },
] as const;

/** An unsaved scan is a draft; drafts older than this are swept. */
export const ABANDONED_SCAN_MS = 24 * 60 * 60 * 1000;

export function sniffImageMime(bytes: Uint8Array): LabelImageMime | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

export interface LabelUpload {
  panel: LabelImage;
  front: LabelImage | null;
  record: LabelImage | null;
  barcode: string | null;
}

export type UploadRead = { ok: true; upload: LabelUpload } | { ok: false; status: number; error: string };

async function readImage(value: FormDataEntryValue | null, cap: number, label: string) {
  if (value === null) return { ok: true as const, image: null };
  if (typeof value === "string") return { ok: false as const, error: `${label} must be an image file.` };
  if (value.size === 0) return { ok: true as const, image: null };
  if (value.size > cap) {
    return { ok: false as const, error: `${label} is too large (max ${Math.round(cap / 100_000) / 10} MB).` };
  }
  const data = Buffer.from(await value.arrayBuffer());
  const mime = sniffImageMime(data);
  if (!mime) return { ok: false as const, error: `${label} isn't a JPEG, PNG or WebP image.` };
  return { ok: true as const, image: { data, mime } };
}

export async function readLabelUpload(form: FormData): Promise<UploadRead> {
  // Count every file part, whatever its name: more than the three known
  // fields is refused outright rather than silently ignored.
  let files = 0;
  for (const [, value] of form.entries()) if (typeof value !== "string") files += 1;
  if (files > LABEL_UPLOAD_FIELDS.length) {
    return { ok: false, status: 400, error: "Send at most two photos." };
  }
  if (form.getAll("panel").length > 1 || form.getAll("front").length > 1 || form.getAll("record").length > 1) {
    return { ok: false, status: 400, error: "Send at most two photos." };
  }

  const panel = await readImage(form.get("panel"), MAX_IMAGE_BYTES, "The nutrition panel photo");
  if (!panel.ok) return { ok: false, status: 400, error: panel.error };
  if (!panel.image) return { ok: false, status: 400, error: "A photo of the nutrition panel is required." };

  const front = await readImage(form.get("front"), MAX_IMAGE_BYTES, "The package photo");
  if (!front.ok) return { ok: false, status: 400, error: front.error };

  const record = await readImage(form.get("record"), MAX_RECORD_BYTES, "The record copy");
  if (!record.ok) return { ok: false, status: 400, error: record.error };

  const rawBarcode = form.get("barcode");
  const barcode = typeof rawBarcode === "string" && /^\d{8,14}$/.test(rawBarcode.trim()) ? rawBarcode.trim() : null;

  return { ok: true, upload: { panel: panel.image, front: front.image, record: record.image, barcode } };
}

export type ExtractResponse =
  | {
      ok: true;
      scanId: string;
      status: "extracted" | "partial";
      note: string | null;
      draft: FoodDraft;
      /** Flags from reading the label (conversions, doubts, unreadable rows). */
      extractionFlags: DraftFlag[];
      /** The sanity checks on the numbers as read — the client re-runs these live. */
      checkFlags: DraftFlag[];
    }
  | { ok: false; reason: ExtractFailureReason; error: string };

/**
 * Run one extraction and record it. A scan row is written only when there is
 * something to trace (an extraction, even a partial one); a configuration or
 * availability failure stores nothing, photo included.
 */
export async function runLabelExtraction(
  userId: string,
  upload: LabelUpload,
  options: { client?: ExtractClient; model?: string } = {},
): Promise<ExtractResponse> {
  const outcome = await extractLabel({ panel: upload.panel, front: upload.front }, options);
  if (!outcome.ok) return { ok: false, reason: outcome.reason, error: outcome.message };

  const { draft, flags } = draftFromExtraction(outcome.extraction, upload.barcode ?? "");
  const stored = upload.record ?? upload.panel;

  const scan = await prisma.foodLabelScan.create({
    data: {
      userId,
      barcode: upload.barcode,
      status: outcome.status,
      model: outcome.model,
      attempts: outcome.attempts,
      extraction: JSON.stringify(outcome.extraction),
      flags: JSON.stringify(flags),
      panelImage: new Uint8Array(stored.data),
      panelMime: stored.mime,
    },
    select: { id: true },
  });

  return {
    ok: true,
    scanId: scan.id,
    status: outcome.status,
    note: outcome.note,
    draft,
    extractionFlags: flags,
    checkFlags: checkFoodDraft(draft),
  };
}

/** The stored label photo for one of the user's own scans. */
export async function getLabelPhoto(
  userId: string,
  scanId: string,
): Promise<{ data: Uint8Array; mime: string } | null> {
  const scan = await prisma.foodLabelScan.findFirst({
    where: { id: scanId, userId },
    select: { panelImage: true, panelMime: true },
  });
  if (!scan?.panelImage || !scan.panelMime) return null;
  return { data: scan.panelImage, mime: scan.panelMime };
}

/**
 * Drop scans that never became a food — the user took the photo and walked
 * away. Run from the daily maintenance tick; never fatal there.
 */
export async function sweepAbandonedLabelScans(now: Date = new Date()): Promise<number> {
  const result = await prisma.foodLabelScan.deleteMany({
    where: { foodItemId: null, createdAt: { lt: new Date(now.getTime() - ABANDONED_SCAN_MS) } },
  });
  return result.count;
}
