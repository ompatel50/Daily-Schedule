import type { Metadata } from "next";
import { Suspense } from "react";
import { Activity, Dumbbell, Flame, Timer, Trophy } from "lucide-react";

import { CategoryBarChart } from "@/components/shared/charts";
import { PageHeader } from "@/components/shared/page-header";
import { SectionCard } from "@/components/shared/section-card";
import { StatCard } from "@/components/shared/stat-card";
import { Skeleton } from "@/components/ui/skeleton";
import { WorkoutManager, type WorkoutView } from "@/components/workouts/workout-manager";
import { ProgressionCard } from "@/components/workouts/progression-card";
import { SessionPanel, type SessionView } from "@/components/workouts/session-panel";
import { WORKOUT_TYPE_META, type WorkoutType } from "@/lib/enums";
import { formatDay, formatDuration, isDayKey, lastNDays, shiftDay } from "@/lib/date";
import { personalRecords } from "@/lib/logic/workouts";
import { formatNumber, groupBy, pct, sum } from "@/lib/utils";
import {
  getToday,
  getExerciseNames,
  getGoalMap,
  getRecentWorkouts,
  getUser,
  getWindowStats,
  getWorkouts,
  getWorkoutTemplates,
} from "@/server/queries";
import { getSummaries } from "@/server/summaries";

export const metadata: Metadata = { title: "Workouts" };
export const dynamic = "force-dynamic";

export default async function WorkoutsPage({
  searchParams,
}: {
  searchParams: Promise<{ date?: string; new?: string }>;
}) {
  const params = await searchParams;
  const todayKey = await getToday();
  const date = params.date && isDayKey(params.date) ? params.date : todayKey;

  const user = await getUser();
  const [templates, exerciseNames, goals, thisWeek, historyWorkouts, summaries] =
    await Promise.all([
      getWorkoutTemplates(),
      getExerciseNames(),
      getGoalMap(),
      getWindowStats(shiftDay(todayKey, -6), todayKey),
      getWorkouts(shiftDay(todayKey, -89), todayKey),
      getSummaries(user.id, shiftDay(todayKey, -27), todayKey),
    ]);

  // The 90-day history already contains the recent list (newest first) —
  // fetching it twice was pure duplication. Only a sparse history (fewer
  // than 25 workouts in 90 days) needs the wider fallback query.
  const recent =
    historyWorkouts.length >= 25 ? historyWorkouts.slice(0, 25) : await getRecentWorkouts(25);

  const workoutGoal = goals.get("workouts_per_week")?.target ?? 0;
  const summaryByDate = new Map(summaries.map((summary) => [summary.date, summary]));

  const trend = lastNDays(28, todayKey).map((day) => ({
    label: formatDay(day, "M/d"),
    minutes: summaryByDate.get(day)?.workoutMinutes ?? 0,
    day,
  }));

  const byType = groupBy(historyWorkouts, (workout) => workout.type);
  const typeBreakdown = Object.entries(byType)
    .map(([type, list]) => ({
      label: WORKOUT_TYPE_META[type as WorkoutType]?.label ?? type,
      count: list.length,
      minutes: sum(list, (workout) => workout.durationMin),
    }))
    .sort((a, b) => b.minutes - a.minutes)
    .slice(0, 6);

  const records = personalRecords(
    historyWorkouts.map((workout) => ({
      date: workout.date,
      sets: workout.sets.map((set) => ({
        exercise: set.exercise,
        reps: set.reps,
        weightKg: set.weightKg,
        completed: set.completed,
      })),
    })),
  ).slice(0, 6);

  // The open session, if there is one. Deliberately not filtered by `date`: a
  // session started before midnight is still yours at 00:30, and the panel must
  // appear regardless of which day the page is showing.
  const live = recent.find((workout) => workout.status === "in_progress") ?? null;
  const session: SessionView | null = live
    ? {
        id: live.id,
        name: live.name,
        date: live.date,
        startedAt: live.startedAt?.toISOString() ?? null,
        restSecDefault: live.restSecDefault,
        sets: live.sets.map((set) => ({
          id: set.id,
          exercise: set.exercise,
          setNumber: set.setNumber,
          supersetGroup: set.supersetGroup,
          reps: set.reps,
          weightKg: set.weightKg,
          durationSec: set.durationSec,
          distanceM: set.distanceM,
          targetReps: set.targetReps,
          targetWeightKg: set.targetWeightKg,
          restSec: set.restSec,
          rpe: set.rpe,
          completed: set.completed,
          completedAt: set.completedAt?.toISOString() ?? null,
          sortOrder: set.sortOrder,
        })),
      }
    : null;

  const views: WorkoutView[] = recent
    // The live session has its own surface; showing it in the history list too
    // would be the Phase 8 mistake — two places to act on the same thing.
    .filter((workout) => workout.status !== "in_progress")
    .map((workout) => ({
    id: workout.id,
    date: workout.date,
    time: workout.time,
    name: workout.name,
    type: workout.type,
    durationMin: workout.durationMin,
    intensity: workout.intensity,
    caloriesBurned: workout.caloriesBurned,
    avgHeartRate: workout.avgHeartRate,
    distanceKm: workout.distanceKm,
    perceivedEffort: workout.perceivedEffort,
    notes: workout.notes,
    status: workout.status,
    setCount: workout.sets.length,
    sets: workout.sets.map((set) => ({
      exercise: set.exercise,
      reps: set.reps,
      weightKg: set.weightKg,
      durationSec: set.durationSec,
      distanceM: set.distanceM,
      completed: set.completed,
    })),
  }));

  const ninetyDayMinutes = sum(historyWorkouts, (workout) => workout.durationMin);

  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader
        title="Workouts"
        description="Log training, review the history, watch the trend."
      />

      <div className="stat-grid mb-6">
        <StatCard
          label="This week"
          value={`${thisWeek.workouts}`}
          hint={workoutGoal > 0 ? `of ${workoutGoal} target` : "sessions"}
          icon={Dumbbell}
          accent="text-domain-workout"
          progress={pct(thisWeek.workouts, workoutGoal)}
          progressClassName="bg-domain-workout"
        />
        <StatCard
          label="Weekly minutes"
          value={formatDuration(thisWeek.workoutMinutes)}
          hint="time under tension"
          icon={Timer}
          accent="text-domain-workout"
        />
        <StatCard
          label="Calories burned"
          value={formatNumber(thisWeek.caloriesBurned)}
          hint="last 7 days"
          icon={Flame}
          accent="text-orange-500"
        />
        <StatCard
          label="90-day volume"
          value={formatDuration(ninetyDayMinutes)}
          hint={`${historyWorkouts.length} sessions`}
          icon={Activity}
          accent="text-domain-health"
        />
      </div>

      {session && (
        <div className="mb-6">
          <SessionPanel session={session} />
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-5">
        <div className="lg:col-span-3">
          <Suspense fallback={<Skeleton className="h-96 w-full" />}>
            <WorkoutManager
              activeSessionId={session?.id ?? null}
              date={date}
              workouts={views}
              templates={templates.map((template) => ({
                id: template.id,
                name: template.name,
                type: template.type,
                durationMin: template.durationMin,
                exerciseCount: template.parsedExercises.length,
                useCount: template.useCount,
              }))}
              exerciseNames={exerciseNames}
            />
          </Suspense>
        </div>

        <div className="space-y-6 lg:col-span-2">
          <ProgressionCard exercises={exerciseNames} unitSystem={user.unitSystem} />

          <SectionCard
            title="Training load"
            icon={Activity}
            accent="text-domain-workout"
            description="Minutes per day, last 4 weeks"
          >
            <CategoryBarChart
              data={trend}
              dataKey="minutes"
              height={180}
              unit=" min"
              color="hsl(var(--domain-workout))"
              highlight={todayKey}
            />
          </SectionCard>

          {typeBreakdown.length > 0 && (
            <SectionCard
              title="Training mix"
              icon={Dumbbell}
              accent="text-domain-workout"
              description="Last 90 days"
            >
              <div className="space-y-2">
                {typeBreakdown.map((row) => {
                  const share = pct(row.minutes, typeBreakdown[0].minutes);
                  return (
                    <div key={row.label}>
                      <div className="flex items-center justify-between text-sm">
                        <span>{row.label}</span>
                        <span className="tabular text-xs text-muted-foreground">
                          {row.count}× · {formatDuration(row.minutes)}
                        </span>
                      </div>
                      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-secondary">
                        <div
                          className="h-full rounded-full bg-domain-workout"
                          style={{ width: `${share}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </SectionCard>
          )}

          {records.length > 0 && (
            <SectionCard
              title="Personal bests"
              icon={Trophy}
              accent="text-amber-500"
              description="Estimated 1RM from logged sets"
            >
              <div className="space-y-1.5">
                {records.map((record) => (
                  <div
                    key={record.exercise}
                    className="flex items-center justify-between border-b pb-1.5 text-sm last:border-0"
                  >
                    <span className="truncate">{record.exercise}</span>
                    <span className="tabular shrink-0 text-xs text-muted-foreground">
                      {formatNumber(record.weightKg, 1)} kg × {record.reps} ·{" "}
                      <span className="font-medium text-foreground">
                        {formatNumber(record.oneRepMax, 1)} kg
                      </span>
                    </span>
                  </div>
                ))}
              </div>
            </SectionCard>
          )}
        </div>
      </div>
    </div>
  );
}
