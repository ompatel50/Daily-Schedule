/**
 * Phase 5 (feature 12) against real PostgreSQL: the timing facts the new
 * correlation candidates read — when the last entry was logged, caffeine
 * after 2 pm, planning the night before — folded by the real `recomputeDay`
 * in the user's own timezone and day reset, per user; and the bounded lazy
 * refresh that brings pre-Phase-5 summary rows up to date.
 */
import { beforeEach, describe, expect, it } from "vitest";

import { shiftDay } from "@/lib/date";
import { FACTS_VERSION } from "@/lib/logic/daily-facts";
import { prisma } from "@/lib/prisma";
import { getCorrelationReport } from "@/server/insights";
import { getDailyFacts, recomputeDay, refreshStaleSummaries } from "@/server/summaries";
import { resetDatabase, twoUsers, type User } from "./helpers";

let alice: User;
let bob: User;

const DAY = "2026-09-10";
/** America/New_York is UTC−4 in September: local = UTC − 4 h. */
const local = (date: string, time: string) => new Date(`${date}T${time}:00-04:00`);

async function factOf(userId: string, date: string) {
  const [fact] = await getDailyFacts(userId, date, date);
  return fact;
}

async function food(userId: string) {
  return prisma.foodItem.create({
    data: { userId, name: "Toast", searchKey: "toast", calories: 100, protein: 4, isCustom: true, provider: "custom" },
  });
}

async function entryAt(userId: string, date: string, loggedAt: Date) {
  const item = await food(userId);
  const meal = await prisma.meal.create({ data: { userId, date, type: "snack" } });
  await prisma.mealEntry.create({
    data: { mealId: meal.id, foodItemId: item.id, calories: 100, protein: 4, carbs: 10, fat: 2, createdAt: loggedAt },
  });
}

async function caffeine(userId: string, date: string, mg: number, at: Date | null) {
  await prisma.healthMetric.create({
    data: { userId, date, type: "caffeine_mg", value: mg, unit: "mg", source: "manual", recordedAt: at },
  });
}

beforeEach(async () => {
  await resetDatabase();
  ({ alice, bob } = await twoUsers());
  await prisma.user.updateMany({
    where: { id: { in: [alice.id, bob.id] } },
    data: { timezone: "America/New_York", dayResetMinute: 240 },
  });
});

describe("timing facts", () => {
  it("times the last entry logged during the operational day, after-midnight tail included", async () => {
    await entryAt(alice.id, DAY, local(DAY, "12:15"));
    await entryAt(alice.id, DAY, local(DAY, "21:30"));
    // 00:40 the next calendar morning is still this operational day (reset 4:00).
    await entryAt(alice.id, DAY, local(shiftDay(DAY, 1), "00:40"));
    // Back-filled two days later: no evidence of when it was eaten.
    await entryAt(alice.id, DAY, local(shiftDay(DAY, 2), "09:00"));
    await recomputeDay(alice.id, DAY);
    const fact = await factOf(alice.id, DAY);
    expect(fact.lastMealMinute).toBe(24 * 60 + 40);
    expect(fact.hasTimingFacts).toBe(true);
  });

  it("a day whose entries were all back-filled has no timing, not an early meal", async () => {
    await entryAt(alice.id, DAY, local(shiftDay(DAY, 3), "08:00"));
    await recomputeDay(alice.id, DAY);
    const fact = await factOf(alice.id, DAY);
    expect(fact.mealCount).toBe(1);
    expect(fact.lastMealMinute).toBeNull();
  });

  it("splits caffeine at 2 pm local, and stays unknown when it can't tell", async () => {
    await caffeine(alice.id, DAY, 80, local(DAY, "09:00"));
    await caffeine(alice.id, DAY, 63, local(DAY, "15:10"));
    await recomputeDay(alice.id, DAY);
    expect(await factOf(alice.id, DAY)).toMatchObject({ caffeineMg: 143, lateCaffeineMg: 63 });

    const morningOnly = shiftDay(DAY, 1);
    await caffeine(alice.id, morningOnly, 95, local(morningOnly, "08:30"));
    await recomputeDay(alice.id, morningOnly);
    expect(await factOf(alice.id, morningOnly)).toMatchObject({ caffeineMg: 95, lateCaffeineMg: 0 });

    const untimed = shiftDay(DAY, 2);
    await caffeine(alice.id, untimed, 95, null);
    await recomputeDay(alice.id, untimed);
    expect(await factOf(alice.id, untimed)).toMatchObject({ caffeineMg: 95, lateCaffeineMg: null });

    const none = shiftDay(DAY, 3);
    await recomputeDay(alice.id, none);
    expect(await factOf(alice.id, none)).toMatchObject({ caffeineMg: null, lateCaffeineMg: null });
  });

  it("counts blocks and tasks created the evening before, never generated occurrences", async () => {
    const evening = local(shiftDay(DAY, -1), "21:00");
    await prisma.scheduleItem.create({
      data: { userId: alice.id, title: "Deep work", date: DAY, startMinute: 540, endMinute: 600, createdAt: evening },
    });
    // Made on the day itself — not planning ahead.
    await prisma.scheduleItem.create({
      data: { userId: alice.id, title: "Call", date: DAY, startMinute: 700, endMinute: 730, createdAt: local(DAY, "09:00") },
    });
    // A materialised occurrence of an older series: generated, not planned.
    const parent = await prisma.scheduleItem.create({
      data: { userId: alice.id, title: "Standup", date: "2026-08-01", recurrenceRule: "FREQ=DAILY", createdAt: new Date("2026-08-01T12:00:00Z") },
    });
    await prisma.scheduleItem.create({
      data: { userId: alice.id, title: "Standup", date: DAY, seriesId: parent.id, createdAt: evening },
    });
    await prisma.task.create({ data: { userId: alice.id, title: "Pay rent", dueDate: DAY, createdAt: local(shiftDay(DAY, -1), "22:30") } });
    // Bob planned too — none of it is Alice's.
    await prisma.task.create({ data: { userId: bob.id, title: "Bob's", dueDate: DAY, createdAt: evening } });

    await recomputeDay(alice.id, DAY);
    await recomputeDay(bob.id, DAY);
    expect((await factOf(alice.id, DAY)).plannedAhead).toBe(2);
    expect((await factOf(bob.id, DAY)).plannedAhead).toBe(1);
  });

  it("never reads another user's rows", async () => {
    await entryAt(bob.id, DAY, local(DAY, "22:00"));
    await caffeine(bob.id, DAY, 200, local(DAY, "17:00"));
    await recomputeDay(alice.id, DAY);
    const fact = await factOf(alice.id, DAY);
    expect(fact).toMatchObject({ lastMealMinute: null, caffeineMg: null, lateCaffeineMg: null, plannedAhead: 0 });
  });
});

describe("pre-Phase-5 rows", () => {
  it("read as no timing evidence until refreshed, then carry the facts", async () => {
    await entryAt(alice.id, DAY, local(DAY, "22:15"));
    await prisma.calendarDaySummary.create({ data: { userId: alice.id, date: DAY, mealCount: 1, calories: 100 } });
    const before = await factOf(alice.id, DAY);
    expect(before).toMatchObject({ hasTimingFacts: false, lastMealMinute: null });

    await getCorrelationReport(alice.id, DAY);
    const after = await factOf(alice.id, DAY);
    expect(after).toMatchObject({ hasTimingFacts: true, lastMealMinute: 22 * 60 + 15 });
    const row = await prisma.calendarDaySummary.findUniqueOrThrow({ where: { userId_date: { userId: alice.id, date: DAY } } });
    expect(row.factsVersion).toBe(FACTS_VERSION);
  });

  it("refreshes a bounded batch, newest first, and only the reader's rows", async () => {
    for (let index = 0; index < 12; index += 1) {
      await prisma.calendarDaySummary.create({ data: { userId: alice.id, date: shiftDay(DAY, -index) } });
    }
    await prisma.calendarDaySummary.create({ data: { userId: bob.id, date: DAY } });

    expect(await refreshStaleSummaries(alice.id, shiftDay(DAY, -30), DAY, 5)).toBe(5);
    const rows = await prisma.calendarDaySummary.findMany({
      where: { userId: alice.id },
      select: { date: true, factsVersion: true },
      orderBy: { date: "desc" },
    });
    expect(rows.slice(0, 5).every((row) => row.factsVersion === FACTS_VERSION)).toBe(true);
    expect(rows.slice(5).every((row) => row.factsVersion === 0)).toBe(true);
    const bobsRow = await prisma.calendarDaySummary.findFirstOrThrow({ where: { userId: bob.id } });
    expect(bobsRow.factsVersion).toBe(0);

    expect(await refreshStaleSummaries(alice.id, shiftDay(DAY, -30), DAY, 40)).toBe(7);
    expect(await refreshStaleSummaries(alice.id, shiftDay(DAY, -30), DAY, 40)).toBe(0);
  });
});
