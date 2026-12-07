import { NextResponse, type NextRequest } from "next/server";

import { consumeRateLimit } from "@/server/auth/rate-limit";
import { getCurrentUser } from "@/server/auth/current-user";
import {
  EXTRACT_RATE_LIMITS,
  MAX_REQUEST_BYTES,
  readLabelUpload,
  runLabelExtraction,
} from "@/server/nutrition/label-scans";
import { logRedactedError } from "@/server/safe-error";

/**
 * Quick Add Food → "Photograph the label": one or two photos in, an
 * editable draft out. NOTHING is saved as a food here — the review screen's
 * Save is the only write (src/server/actions/nutrition.ts saveScannedFood).
 *
 * Order matters, cheapest refusal first: auth, then the declared size, then
 * the per-user rate limit (each model call costs money), then the real file
 * checks inside readLabelUpload, then the model. The Anthropic key never
 * leaves the server (src/server/nutrition/label-extract.ts).
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// Two model attempts at ≤25 s each. A literal, held to every plan's ceiling
// by tests/deploy-config.test.ts.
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

  for (const fence of EXTRACT_RATE_LIMITS) {
    const allowed = await consumeRateLimit(`${fence.scope}:${user.id}`, fence.limit, fence.windowMs);
    if (!allowed) {
      return NextResponse.json(
        {
          ok: false,
          reason: "rate_limited",
          error:
            fence.windowMs <= 60_000
              ? "Too many label scans in a row. Wait a minute and try again."
              : "You've reached today's label-scan limit. You can still enter the label by hand.",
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

  const read = await readLabelUpload(form);
  if (!read.ok) return NextResponse.json({ ok: false, error: read.error }, { status: read.status });

  try {
    const result = await runLabelExtraction(user.id, read.upload);
    if (!result.ok) {
      const status = result.reason === "rate_limited" ? 429 : result.reason === "not_configured" ? 503 : 502;
      return NextResponse.json(result, { status });
    }
    return NextResponse.json(result);
  } catch (error) {
    const reference = logRedactedError("label-extract", error);
    return NextResponse.json(
      { ok: false, reason: "unavailable", error: `Label reading failed (reference ${reference}). Enter it by hand.` },
      { status: 500 },
    );
  }
}
