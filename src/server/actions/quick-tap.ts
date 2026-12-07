"use server";

import { revalidatePath } from "next/cache";

import { getCurrentUser, prisma } from "@/lib/db";
import { consumeRateLimit } from "@/server/auth/rate-limit";
import { isQuickTapFingerprint, QUICK_TAP_METRIC, quickTapFingerprint } from "@/lib/logic/quick-tap";
import { HEALTH_METRIC_RULES } from "@/lib/logic/health";
import {
  fail,
  fromZod,
  quickTapPresetsSchema,
  quickTapSchema,
  succeed,
  type ActionResult,
} from "@/lib/validation";
import { dispatchAutomationEvent, healthMetricContext } from "@/server/automation";
import { recomputeDay } from "@/server/summaries";

/**
 * Water and caffeine quick taps. A tap is one row of the existing
 * `hydration_ml` / `caffeine_mg` metric in the manual source group — no
 * parallel water table — so the day total, the hydration target, the daily
 * facts and the correlations all see it through the same aggregation as
 * every other reading. See src/lib/logic/quick-tap.ts.
 */

/** Generous for a human, a wall for a stuck button: 60 taps a minute. */
const TAP_RATE_LIMIT = { limit: 60, windowMs: 60_000 };

function revalidateAll() {
  revalidatePath("/", "layout");
}

export async function logQuickTap(
  input: unknown,
): Promise<ActionResult<{ id: string; duplicate: boolean }>> {
  const parsed = quickTapSchema.safeParse(input);
  if (!parsed.success) return fromZod(parsed.error);
  const { date, kind, amount, idempotencyKey } = parsed.data;

  const user = await getCurrentUser();
  const allowed = await consumeRateLimit(`quick-tap:${user.id}`, TAP_RATE_LIMIT.limit, TAP_RATE_LIMIT.windowMs);
  if (!allowed) return fail("Slow down a little — too many taps in a minute.");

  const type = QUICK_TAP_METRIC[kind];
  const fingerprint = quickTapFingerprint(idempotencyKey);
  const existing = await prisma.healthMetric.findUnique({
    where: { userId_fingerprint: { userId: user.id, fingerprint } },
    select: { id: true },
  });
  if (existing) return succeed({ id: existing.id, duplicate: true });

  let metric;
  try {
    metric = await prisma.healthMetric.create({
      data: {
        userId: user.id,
        date,
        type,
        value: amount,
        unit: HEALTH_METRIC_RULES[type].canonicalUnit,
        source: "manual",
        recordedAt: new Date(),
        fingerprint,
        notes: "Quick tap",
      },
    });
  } catch (error) {
    // Two requests with the same key raced past the read: the unique
    // (userId, fingerprint) index lets exactly one through.
    if (typeof error === "object" && error && (error as { code?: string }).code === "P2002") {
      const row = await prisma.healthMetric.findUnique({
        where: { userId_fingerprint: { userId: user.id, fingerprint } },
        select: { id: true },
      });
      if (row) return succeed({ id: row.id, duplicate: true });
    }
    throw error;
  }

  await recomputeDay(user.id, date);
  await dispatchAutomationEvent(user.id, {
    module: "health_metric",
    event: "created",
    recordId: metric.id,
    context: healthMetricContext(metric),
    date,
  });
  revalidateAll();
  return succeed({ id: metric.id, duplicate: false });
}

/** Undo one tap. Only quick-tap rows can be removed here — never an import. */
export async function undoQuickTap(id: string): Promise<ActionResult<null>> {
  if (typeof id !== "string" || id.length === 0) return fail("Nothing to undo");
  const user = await getCurrentUser();
  const row = await prisma.healthMetric.findFirst({
    where: { id, userId: user.id },
    select: { id: true, date: true, fingerprint: true },
  });
  if (!row || !isQuickTapFingerprint(row.fingerprint)) return fail("That tap is already gone");

  await prisma.healthMetric.delete({ where: { id: row.id } });
  await recomputeDay(user.id, row.date);
  revalidateAll();
  return succeed(null);
}

export async function saveQuickTapPresets(input: unknown): Promise<ActionResult<null>> {
  const parsed = quickTapPresetsSchema.safeParse(input);
  if (!parsed.success) return fromZod(parsed.error);
  const user = await getCurrentUser();
  await prisma.user.update({
    where: { id: user.id },
    data: { quickTapPresets: JSON.stringify(parsed.data) },
  });
  revalidateAll();
  return succeed(null);
}
