import "server-only";

import { prisma } from "@/lib/prisma";
import { plateDrafts, type PlateDraft } from "@/lib/logic/plate";
import { searchAllFoods, toResultView, type FoodResultView } from "@/server/food";
import type { ExtractClient, ExtractFailureReason, LabelImage } from "@/server/nutrition/label-extract";
import { MAX_IMAGE_BYTES, MAX_RECORD_BYTES, sniffImageMime } from "@/server/nutrition/label-scans";
import { extractPlate } from "@/server/nutrition/plate-extract";

/**
 * The pipeline behind POST /api/nutrition/plate. Same fences as the label
 * reader (src/server/nutrition/label-scans.ts): the request size, the exact
 * file fields and their real type by magic bytes are checked before the
 * model is asked; a per-user burst limit and a daily ceiling bound cost.
 * Nothing is logged here — the review screen's "Log" is the only write to
 * the food log (src/server/actions/plate.ts).
 */

/** photo (required) + a second angle (optional) + the record copy (optional). */
export const PLATE_UPLOAD_FIELDS = ["photo", "photo2", "record"] as const;

export const PLATE_RATE_LIMITS = [
  { scope: "plate-extract:min", limit: 6, windowMs: 60_000 },
  { scope: "plate-extract:day", limit: 40, windowMs: 86_400_000 },
] as const;

export const ABANDONED_PLATE_SCAN_MS = 24 * 60 * 60 * 1000;

export interface PlateUpload {
  photos: LabelImage[];
  record: LabelImage | null;
}

type ImageRead = { ok: true; image: LabelImage | null } | { ok: false; error: string };

async function readImage(value: FormDataEntryValue | null, cap: number, label: string): Promise<ImageRead> {
  if (value === null) return { ok: true, image: null };
  if (typeof value === "string") return { ok: false, error: `${label} must be an image file.` };
  if (value.size === 0) return { ok: true, image: null };
  if (value.size > cap) return { ok: false, error: `${label} is too large (max ${Math.round(cap / 100_000) / 10} MB).` };
  const data = Buffer.from(await value.arrayBuffer());
  const mime = sniffImageMime(data);
  if (!mime) return { ok: false, error: `${label} isn't a JPEG, PNG or WebP image.` };
  return { ok: true, image: { data, mime } };
}

export async function readPlateUpload(
  form: FormData,
): Promise<{ ok: true; upload: PlateUpload } | { ok: false; status: number; error: string }> {
  let files = 0;
  for (const [, value] of form.entries()) if (typeof value !== "string") files += 1;
  if (files > PLATE_UPLOAD_FIELDS.length || PLATE_UPLOAD_FIELDS.some((field) => form.getAll(field).length > 1)) {
    return { ok: false, status: 400, error: "Send at most two photos of the meal." };
  }
  const first = await readImage(form.get("photo"), MAX_IMAGE_BYTES, "The meal photo");
  if (!first.ok) return { ok: false, status: 400, error: first.error };
  if (!first.image) return { ok: false, status: 400, error: "A photo of the meal is required." };
  const second = await readImage(form.get("photo2"), MAX_IMAGE_BYTES, "The second photo");
  if (!second.ok) return { ok: false, status: 400, error: second.error };
  const record = await readImage(form.get("record"), MAX_RECORD_BYTES, "The record copy");
  if (!record.ok) return { ok: false, status: 400, error: record.error };
  return {
    ok: true,
    upload: { photos: second.image ? [first.image, second.image] : [first.image], record: record.image },
  };
}

export interface PlateReviewItem extends PlateDraft {
  /** Up to three of the user's foods / the local database, best first. */
  candidates: FoodResultView[];
}

export type PlateResponse =
  | {
      ok: true;
      scanId: string;
      status: "extracted" | "partial";
      note: string | null;
      /** Set when the photo isn't food — no rows, just this. */
      notFood: string | null;
      items: PlateReviewItem[];
    }
  | { ok: false; reason: ExtractFailureReason; error: string };

/** Local matches only: fast, offline-safe, never a provider call per item. */
export async function matchPlateItems(userId: string, drafts: PlateDraft[]): Promise<PlateReviewItem[]> {
  const out: PlateReviewItem[] = [];
  for (const draft of drafts) {
    const found = await searchAllFoods(userId, draft.name, { limit: 3, localOnly: true }).catch(() => null);
    out.push({ ...draft, candidates: (found?.results ?? []).slice(0, 3).map(toResultView) });
  }
  return out;
}

export async function runPlateExtraction(
  userId: string,
  upload: PlateUpload,
  options: { client?: ExtractClient; model?: string } = {},
): Promise<PlateResponse> {
  const outcome = await extractPlate(upload.photos, options);
  if (!outcome.ok) return { ok: false, reason: outcome.reason, error: outcome.message };

  const stored = upload.record ?? upload.photos[0];
  const scan = await prisma.mealPhotoScan.create({
    data: {
      userId,
      status: outcome.status,
      model: outcome.model,
      attempts: outcome.attempts,
      extraction: JSON.stringify(outcome.extraction),
      photo: new Uint8Array(stored.data),
      photoMime: stored.mime,
    },
    select: { id: true },
  });

  const notFood = outcome.extraction.isFood
    ? null
    : outcome.extraction.notFoodReason?.trim() || "This photo doesn't look like a meal.";
  return {
    ok: true,
    scanId: scan.id,
    status: outcome.status,
    note: outcome.note,
    notFood,
    items: await matchPlateItems(userId, plateDrafts(outcome.extraction)),
  };
}

export async function getPlatePhoto(userId: string, scanId: string): Promise<{ data: Uint8Array; mime: string } | null> {
  const scan = await prisma.mealPhotoScan.findFirst({
    where: { id: scanId, userId },
    select: { photo: true, photoMime: true },
  });
  if (!scan?.photo || !scan.photoMime) return null;
  return { data: scan.photo, mime: scan.photoMime };
}

/** Drafts the user never logged lose their row and photo after a day. */
export async function sweepAbandonedPlateScans(now: Date = new Date()): Promise<number> {
  const result = await prisma.mealPhotoScan.deleteMany({
    where: { loggedAt: null, createdAt: { lt: new Date(now.getTime() - ABANDONED_PLATE_SCAN_MS) } },
  });
  return result.count;
}
