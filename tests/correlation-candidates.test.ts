import { describe, expect, it } from "vitest";

import {
  CORRELATION_CANDIDATES,
  CORRELATION_VARIABLES,
  MIN_PAIRED_OBSERVATIONS,
  computeCorrelations,
  describeFinding,
  describePair,
  describeSplit,
} from "@/lib/logic/correlations";
import {
  LATE_CAFFEINE_MINUTE,
  LATE_MEAL_MINUTE,
  lastLoggedMinute,
  lateCaffeineMgOf,
  plannedAheadCount,
} from "@/lib/logic/daily-facts";
import { factsFrom } from "./fixtures/daily-fact";

/**
 * Phase 5 (feature 12): the new candidate pairs and the timing facts they
 * read. The statistics are pinned in tests/correlations.test.ts; this file
 * pins what is new — every pair carries a reason, the new variables keep the
 * null rules (no timing evidence → the day drops out), and the new pairs go
 * through the same floor, correction and wording as the old ones.
 */

const START = "2026-03-01";
const window = (days: number) => ({ from: START, to: factsFrom(START, days, () => ({})).at(-1)!.date });

describe("the candidate set", () => {
  it("adds the feature's pairs, each with a stated reason, ids unique", () => {
    const ids = CORRELATION_CANDIDATES.map((candidate) => candidate.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ["late-meal-sleep-next", "late-caffeine-sleep-next", "protein-volume", "plan-ahead-tasks", "hydration-score"]) {
      expect(ids).toContain(id);
    }
    for (const candidate of CORRELATION_CANDIDATES) {
      expect(candidate.reason.length).toBeGreaterThan(20);
      expect(CORRELATION_VARIABLES[candidate.x]).toBeDefined();
      expect(CORRELATION_VARIABLES[candidate.y]).toBeDefined();
      // Reasons explain why a pair is worth a look; they never prescribe.
      expect(candidate.reason).not.toMatch(/\b(should|try to|you must|avoid)\b/i);
    }
    const late = CORRELATION_CANDIDATES.find((candidate) => candidate.id === "late-meal-sleep-next");
    expect(late).toMatchObject({ x: "lateMeal", y: "sleepHours", lag: 1 });
  });

  it("every candidate is pending on an empty history — the correction's m is unchanged by them", () => {
    const report = computeCorrelations(factsFrom(START, 10, () => ({})), window(10));
    expect(report.tested).toBe(0);
    expect(report.pending).toHaveLength(CORRELATION_CANDIDATES.length);
    expect(report.pending.every((pending) => pending.reason.length > 0)).toBe(true);
  });
});

describe("new variables keep the null rules", () => {
  it("late meal: no same-day log is no evidence; 9 pm is the line", () => {
    const { extract } = CORRELATION_VARIABLES.lateMeal;
    const fact = factsFrom(START, 1, () => ({}))[0];
    expect(extract({ ...fact, lastMealMinute: null })).toBeNull();
    expect(extract({ ...fact, lastMealMinute: LATE_MEAL_MINUTE - 1 })).toBe(0);
    expect(extract({ ...fact, lastMealMinute: LATE_MEAL_MINUTE })).toBe(1);
    expect(extract({ ...fact, lastMealMinute: 25 * 60 })).toBe(1);
  });

  it("late caffeine: only days with caffeine logged are measured", () => {
    const { extract } = CORRELATION_VARIABLES.lateCaffeine;
    const fact = factsFrom(START, 1, () => ({}))[0];
    expect(extract({ ...fact, lateCaffeineMg: null })).toBeNull();
    expect(extract({ ...fact, lateCaffeineMg: 0 })).toBe(0);
    expect(extract({ ...fact, lateCaffeineMg: 63 })).toBe(1);
  });

  it("planned ahead: zero is real, but a row that never measured it is unknown", () => {
    const { extract } = CORRELATION_VARIABLES.plannedAhead;
    const fact = factsFrom(START, 1, () => ({}))[0];
    expect(extract({ ...fact, plannedAhead: 0 })).toBe(0);
    expect(extract({ ...fact, plannedAhead: 3 })).toBe(1);
    expect(extract({ ...fact, plannedAhead: 0, hasTimingFacts: false })).toBeNull();
  });
});

describe("new pairs through the engine", () => {
  it("finds late meals followed by shorter sleep, as an association with group means", () => {
    // Late-meal days (every third) are followed by a short night; sleep is
    // credited to the morning it ends, i.e. the next fact.
    const facts = factsFrom(START, 60, (index) => ({
      lastMealMinute: index % 3 === 0 ? 21 * 60 + 40 : 19 * 60,
      sleepHours: (index - 1) % 3 === 0 ? 5.5 + (index % 5) * 0.1 : 7.4 + (index % 4) * 0.1,
    }));
    const report = computeCorrelations(facts, window(60));
    const finding = report.findings.find((entry) => entry.id === "late-meal-sleep-next");
    expect(finding).toBeDefined();
    expect(finding).toMatchObject({ direction: "negative", lag: 1, n: 59 });
    expect(finding!.reason).toMatch(/bedtime/);
    expect(describeFinding(finding!)).toBe("A last meal after 9 pm and sleep the next day moved in opposite directions");
    const split = describeSplit(finding!);
    expect(split).toMatch(/following late-meal days \(20\)/);
    expect(split).toMatch(/following earlier-meal days \(39\)/);
    for (const text of [describeFinding(finding!), split ?? ""]) {
      expect(text).not.toMatch(/because|causes|leads to|improves|should|try to|makes you/i);
    }
  });

  it("drops days with no caffeine logged rather than counting them as 'not late'", () => {
    // 40 days, but caffeine logged on only 20 of them: the pair stays pending.
    const facts = factsFrom(START, 40, (index) => ({
      lateCaffeineMg: index % 2 === 0 ? (index % 4 === 0 ? 80 : 0) : null,
      sleepHours: 7,
    }));
    const pending = computeCorrelations(facts, window(40)).pending.find((entry) => entry.id === "late-caffeine-sleep-next");
    expect(pending).toBeDefined();
    expect(pending!.n).toBeLessThan(MIN_PAIRED_OBSERVATIONS);
  });

  it("tests protein against same-day training volume only on training days", () => {
    const facts = factsFrom(START, 50, (index) => ({
      protein: 90 + (index % 10) * 8,
      workoutCount: index % 5 === 0 ? 0 : 1,
      workoutVolumeKg: index % 5 === 0 ? 0 : 4000 + (index % 10) * 300,
    }));
    const report = computeCorrelations(facts, window(50));
    const finding = report.findings.find((entry) => entry.id === "protein-volume");
    expect(finding).toMatchObject({ direction: "positive", n: 40 });
  });

  it("finds planning the night before alongside more tasks completed", () => {
    const facts = factsFrom(START, 45, (index) => ({
      plannedAhead: index % 2 === 0 ? 2 : 0,
      tasksCompleted: index % 2 === 0 ? 4 + (index % 3) : 1 + (index % 2),
    }));
    const finding = computeCorrelations(facts, window(45)).findings.find((entry) => entry.id === "plan-ahead-tasks");
    expect(finding).toMatchObject({ direction: "positive", n: 45 });
    expect(describeSplit(finding!)).toMatch(/on planned-ahead days \(23\).*on not-planned-ahead days \(22\)/);
  });

  it("names pending pairs plainly", () => {
    expect(describePair({ x: "lateCaffeine", y: "sleepHours", lag: 1 })).toBe("Caffeine after 2 pm · sleep the next day");
    expect(describePair({ x: "protein", y: "workoutVolume", lag: 0 })).toBe("Protein · training volume");
  });
});

describe("timing helpers", () => {
  const window = { start: new Date("2026-09-10T08:00:00Z"), end: new Date("2026-09-11T08:00:00Z") };
  const tz = "America/New_York";

  it("lastLoggedMinute: latest in-window log on the operational axis", () => {
    const logs = [
      new Date("2026-09-10T16:00:00Z"), // 12:00
      new Date("2026-09-11T04:30:00Z"), // 00:30 next morning → 1470
      new Date("2026-09-12T13:00:00Z"), // back-filled later: ignored
    ];
    expect(lastLoggedMinute(logs, window, tz, 240)).toBe(1470);
    expect(lastLoggedMinute([new Date("2026-09-12T13:00:00Z")], window, tz, 240)).toBeNull();
    expect(lastLoggedMinute([], window, tz, 240)).toBeNull();
  });

  it("lateCaffeineMgOf: splits at 2 pm, caps at the total, unknown when it can't tell", () => {
    const at = (iso: string) => new Date(iso);
    const morning = { mg: 80, at: at("2026-09-10T13:00:00Z") }; // 09:00
    const afternoon = { mg: 63, at: at("2026-09-10T19:00:00Z") }; // 15:00
    expect(LATE_CAFFEINE_MINUTE).toBe(14 * 60);
    expect(lateCaffeineMgOf([morning, afternoon], 143, tz, 240)).toBe(63);
    expect(lateCaffeineMgOf([morning], 80, tz, 240)).toBe(0);
    expect(lateCaffeineMgOf([morning, { mg: 50, at: null }], 130, tz, 240)).toBeNull();
    expect(lateCaffeineMgOf([afternoon, { mg: 50, at: null }], 113, tz, 240)).toBe(63);
    // Two sources of the same cup: never more late caffeine than the day's total.
    expect(lateCaffeineMgOf([afternoon, afternoon], 63, tz, 240)).toBe(63);
    expect(lateCaffeineMgOf([], null, tz, 240)).toBeNull();
  });

  it("plannedAheadCount: the previous day only, generated occurrences excluded, edits included", () => {
    const previous = { start: new Date("2026-09-09T08:00:00Z"), end: new Date("2026-09-10T08:00:00Z") };
    const evening = new Date("2026-09-10T01:00:00Z");
    const count = plannedAheadCount(
      [
        { createdAt: evening, seriesId: null, isException: false },
        { createdAt: evening, seriesId: "s1", isException: false },
        { createdAt: evening, seriesId: "s1", isException: true },
        { createdAt: new Date("2026-09-10T13:00:00Z"), seriesId: null, isException: false },
        { createdAt: new Date("2026-09-01T13:00:00Z"), seriesId: null, isException: false },
      ],
      [{ createdAt: evening }, { createdAt: new Date("2026-09-10T15:00:00Z") }],
      previous,
    );
    expect(count).toBe(3);
  });
});
