import { NextResponse, type NextRequest } from "next/server";

import { getCurrentUser } from "@/server/auth/current-user";
import { getLabelPhoto } from "@/server/nutrition/label-scans";

/**
 * The stored nutrition-panel photo behind a label-scanned food, so a bad
 * entry can be checked against what was actually photographed. Strictly the
 * signed-in user's own scans: another account's id simply does not exist.
 */

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ ok: false, error: "Not signed in." }, { status: 401 });

  const { id } = await context.params;
  const photo = await getLabelPhoto(user.id, id);
  if (!photo) return NextResponse.json({ ok: false, error: "Not found." }, { status: 404 });

  return new Response(Buffer.from(photo.data), {
    headers: {
      "Content-Type": photo.mime,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
