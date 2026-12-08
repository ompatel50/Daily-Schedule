"use server";

import { getCurrentUser, prisma } from "@/lib/db";
import { plateEntryKey } from "@/lib/logic/plate";
import { fail, fromZod, plateLogSchema, succeed, type ActionResult } from "@/lib/validation";
import { logFood } from "@/server/actions/nutrition";

/**
 * Log the reviewed rows of a plate photo. This is the ONLY write the plate
 * feature makes to the food log, and it happens only from the review sheet.
 *
 * Every row goes through `logFood` — the same snapshots, recents and one
 * `meal.created` per entry as a food logged by hand — with a key derived
 * from (scan, original row), so a double tap or a retry after a partial
 * failure never logs a row twice.
 */
export async function logPlateItems(
  input: unknown,
): Promise<ActionResult<{ logged: number; failed: Array<{ row: number; error: string }>; mealId: string | null }>> {
  const parsed = plateLogSchema.safeParse(input);
  if (!parsed.success) return fromZod(parsed.error);
  const user = await getCurrentUser();
  const { scanId, date, mealType, items } = parsed.data;

  const scan = await prisma.mealPhotoScan.findFirst({ where: { id: scanId, userId: user.id }, select: { id: true } });
  if (!scan) return fail("That photo has expired — take it again, or add the foods by hand");
  if (new Set(items.map((item) => item.row)).size !== items.length) return fail("Each row can be logged once");

  let logged = 0;
  let fresh = 0;
  let mealId: string | null = null;
  const failed: Array<{ row: number; error: string }> = [];
  for (const item of items) {
    const result = await logFood({
      date,
      mealType,
      foodItemId: item.foodItemId,
      provider: item.foodItemId ? undefined : item.provider,
      externalId: item.foodItemId ? undefined : item.externalId,
      quantity: item.quantity,
      unit: item.unit,
      idempotencyKey: plateEntryKey(scan.id, item.row),
    });
    if (result.ok) {
      logged += 1;
      if (!result.data.duplicate) fresh += 1;
      mealId = result.data.mealId;
    } else {
      failed.push({ row: item.row, error: result.error });
    }
  }

  if (logged > 0) {
    await prisma.mealPhotoScan.update({
      where: { id: scan.id },
      data: { loggedAt: new Date(), mealId, itemCount: { increment: fresh } },
    });
  }
  if (logged === 0) return fail(failed[0]?.error ?? "Nothing was logged");
  return succeed({ logged, failed, mealId });
}
