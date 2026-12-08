import { NextResponse, type NextRequest } from "next/server";

import { consumeRateLimit } from "@/server/auth/rate-limit";
import { getCurrentUser } from "@/server/auth/current-user";
import { MAX_REQUEST_BYTES } from "@/server/nutrition/label-scans";
import { PLATE_RATE_LIMITS, readPlateUpload, runPlateExtraction } from "@/server/nutrition/plate-scans";
import { logRedactedError } from "@/server/safe-error";

/**
 * Nutrition → "Snap a plate": one or two photos in, estimated review rows
 * out. NOTHING is logged here — the review sheet's "Log" is the only write
 * (src/server/actions/plate.ts). Cheapest refusal first: auth, declared
 * size, the per-user rate limit, the file checks, then the model.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// Two model attempts at ≤25 s each, plus local matching.
export const maxDuration = 60;

export async function POST(request: NextRequest): Promise<NextResponse> {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ ok: false, error: "Not signed in." }, { status: 401 });

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_REQUEST_BYTES) {
    return NextResponse.json(
      { ok: false, error: "The photos are too large. Try again — they are resized before sending." },
      { status: 413 },
    );
  }

  for (const fence of PLATE_RATE_LIMITS) {
    const allowed = await consumeRateLimit(`${fence.scope}:${user.id}`, fence.limit, fence.windowMs);
    if (!allowed) {
      return NextResponse.json(
        {
          ok: false,
          reason: "rate_limited",
          error:
            fence.windowMs <= 60_000
              ? "Too many plate photos in a row. Wait a minute and try again."
              : "You've reached today's plate-photo limit. You can still add the foods by hand.",
        },
        { status: 429 },
      );
    }
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid upload." }, { status: 400 });
  }

  const read = await readPlateUpload(form);
  if (!read.ok) return NextResponse.json({ ok: false, error: read.error }, { status: read.status });

  try {
    const result = await runPlateExtraction(user.id, read.upload);
    if (!result.ok) {
      const status = result.reason === "rate_limited" ? 429 : result.reason === "not_configured" ? 503 : 502;
      return NextResponse.json(result, { status });
    }
    return NextResponse.json(result);
  } catch (error) {
    const reference = logRedactedError("plate-extract", error);
    return NextResponse.json(
      { ok: false, reason: "unavailable", error: `Reading the photo failed (reference ${reference}). Add the foods by hand.` },
      { status: 500 },
    );
  }
}
