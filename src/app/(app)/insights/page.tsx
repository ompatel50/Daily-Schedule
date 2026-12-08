import type { Metadata } from "next";
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  Flame,
  HeartPulse,
  Lightbulb,
  Moon,
  Scale,
  Sparkles,
  TrendingUp,
} from "lucide-react";

import { MetricEntry } from "@/components/health/metric-entry";
import { CorrelationsCard } from "@/components/insights/correlations-card";
import { ObservationsCard } from "@/components/insights/observations-card";
import { TrendAreaChart, TrendLineChart } from "@/components/shared/charts";
import { PageHeader } from "@/components/shared/page-header";
import { SectionCard } from "@/components/shared/section-card";
import { StatCard } from "@/components/shared/stat-card";
import { Badge } from "@/components/ui/badge";
import type { HealthMetricType } from "@/lib/enums";
import { formatDay, formatDuration, lastNDays, shiftDay } from "@/lib/date";
import { buildInsights, suggestFocus } from "@/lib/logic/insights";
import { movingAverage } from "@/lib/logic/scoring";
import { cn, formatNumber, pct } from "@/lib/utils";
import {
  getGoalMap,
  getHabitsWithStats,
  getUser,
  getWindowStats,
} from "@/server/queries";
import { getAnomalyContextFor } from "@/server/anomalies";
import { getMetricSeries } from "@/server/health";
import { getCorrelationReport, getWeeklyReview } from "@/server/insights";
import { scheduleSettingsFor } from "@/server/schedule";
import { getWeekBounds } from "@/lib/logic/schedule";

export const metadata: Metadata = { title: "Insights" };
export const dynamic = "force-dynamic";

const TREND_DAYS = 60;

export default async function InsightsPage() {
  const user = await getUser();
  const settings = scheduleSettingsFor(user);
  const date = settings.today;
  const week = getWeekBounds(date, settings);

  const [thisWeek, lastWeek, habits, goals, metricSeries, review, correlations] =
    await Promise.all([
      getWindowStats(shiftDay(date, -6), date),
      getWindowStats(shiftDay(date, -13), shiftDay(date, -7)),
      getHabitsWithStats(date, { historyDays: 90 }),
      getGoalMap(),
      // Aggregated per-day values from the one health module — a day with rows
      // from several sources charts one number, in the user's display units.
      getMetricSeries(shiftDay(date, -(TREND_DAYS - 1)), date, [
        "body_weight",
        "steps",
        "sleep_hours",
        "resting_hr",
      ]),
      // Uses the configured week start, so "this week" means the same thing here
      // as it does for a times-per-week goal.
      getWeeklyReview(user.id, week.start, week.end, settings),
      getCorrelationReport(user.id, date),
    ]);
  const anomalies = await getAnomalyContextFor(user, settings);

  const calorieGoal = goals.get("calories")?.target ?? 0;
  const workoutGoal = goals.get("workouts_per_week")?.target ?? 0;
  const stepGoal = goals.get("steps")?.target ?? 0;
  const sleepGoal = goals.get("sleep_hours")?.target ?? 0;

  const ranked = habits.slice().sort((a, b) => b.streak - a.streak);
  const bestHabit = ranked[0];
  // Only habits that have actually had a scheduled opportunity can be "weak" —
  // a habit with nothing scheduled yet reports null, not 0%.
  const weakestHabit = habits
    .filter((habit): habit is typeof habit & { completionRate: number } =>
      habit.completionRate !== null,
    )
    .sort((a, b) => a.completionRate - b.completionRate)
    .find((habit) => habit.completionRate < 60);

  const insights = buildInsights(thisWeek, lastWeek, {
    scores: thisWeek.summaries.map((summary) => summary.score),
    bestHabit: bestHabit ? { name: bestHabit.name, streak: bestHabit.streak } : undefined,
    weakestHabit: weakestHabit
      ? { name: weakestHabit.name, completionRate: weakestHabit.completionRate }
      : undefined,
    calorieGoal,
    workoutGoal,
  });

  const focus = suggestFocus(insights);

  // Health series.
  const days = lastNDays(TREND_DAYS, date);
  const series = (type: HealthMetricType) =>
    (metricSeries.get(type) ?? []).map((point) => point.value);

  const weightRaw = series("body_weight");
  const weightSmoothed = movingAverage(weightRaw, 7);
  const weightData = days.map((day, index) => ({
    label: formatDay(day, "M/d"),
    weight: weightRaw[index] ?? null,
    average: weightSmoothed[index] === null ? null : Math.round(weightSmoothed[index]! * 10) / 10,
  }));

  const stepsData = days.map((day, index) => ({
    label: formatDay(day, "M/d"),
    steps: series("steps")[index] ?? 0,
  }));

  const sleepData = days.map((day, index) => ({
    label: formatDay(day, "M/d"),
    sleep: series("sleep_hours")[index] ?? null,
    hr: series("resting_hr")[index] ?? null,
  }));

  const latest = (type: HealthMetricType) => {
    const values = series(type);
    for (let index = values.length - 1; index >= 0; index -= 1) {
      if (values[index] !== null) return values[index];
    }
    return null;
  };

  const latestWeight = latest("body_weight");
  const latestSteps = latest("steps");
  const latestSleep = latest("sleep_hours");
  const latestHr = latest("resting_hr");

  const weightUnit = user.unitSystem === "metric" ? "kg" : "lb";

  return (
    <div className="mx-auto max-w-7xl">
      <PageHeader
        title="Insights"
        description="What changed this week, what's improving, and what to focus on next."
      />

      <div className="stat-grid mb-6">
        <StatCard
          label="Weekly score"
          value={`${thisWeek.averageScore}`}
          hint={`${thisWeek.scoredDays} scored days · last week ${lastWeek.averageScore}`}
          icon={Flame}
          accent="text-emerald-500"
          progress={thisWeek.averageScore}
          progressClassName="bg-emerald-500"
          delta={
            lastWeek.averageScore > 0
              ? Math.round(
                  ((thisWeek.averageScore - lastWeek.averageScore) / lastWeek.averageScore) * 100,
                )
              : undefined
          }
        />
        <StatCard
          label="Scheduled opportunities"
          value={`${
            thisWeek.scheduledOpportunities > 0
              ? pct(thisWeek.metOpportunities, thisWeek.scheduledOpportunities)
              : 0
          }%`}
          hint={`${thisWeek.metOpportunities} of ${thisWeek.scheduledOpportunities} met`}
          icon={CheckCircle2}
          accent="text-domain-planner"
          progress={
            thisWeek.scheduledOpportunities > 0
              ? pct(thisWeek.metOpportunities, thisWeek.scheduledOpportunities)
              : 0
          }
          progressClassName="bg-domain-planner"
        />
        <StatCard
          label="Habit rate"
          value={`${thisWeek.habitsDue > 0 ? pct(thisWeek.habitsDone, thisWeek.habitsDue) : 0}%`}
          hint={`${thisWeek.habitsDone} of ${thisWeek.habitsDue} due`}
          icon={TrendingUp}
          accent="text-domain-habit"
          progress={thisWeek.habitsDue > 0 ? pct(thisWeek.habitsDone, thisWeek.habitsDue) : 0}
          progressClassName="bg-domain-habit"
        />
        <StatCard
          label="Training"
          value={`${thisWeek.workouts}`}
          hint={formatDuration(thisWeek.workoutMinutes)}
          icon={Activity}
          accent="text-domain-workout"
          progress={pct(thisWeek.workouts, workoutGoal)}
          progressClassName="bg-domain-workout"
        />
      </div>

      {/* min-w-0: grid items default to min-content width, and one wide
          intrinsic child would otherwise prop the column past a phone. */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <div className="min-w-0 space-y-6 lg:col-span-2">
          <SectionCard
            title={`Weekly review · ${review.label}`}
            icon={Sparkles}
            accent="text-amber-500"
            description="Counted in scheduled opportunities — rest days are excluded, not failed"
          >
            <div className="mb-4 space-y-3">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <ReviewTally label="Scheduled" value={review.scheduledOpportunities} />
                <ReviewTally label="Completed" value={review.completedOpportunities} />
                <ReviewTally label="Missed" value={review.missedOpportunities} />
                <ReviewTally label="Excused" value={review.excusedOpportunities} />
              </div>

              <div className="space-y-1.5">
                {review.areas.map((area) => (
                  <div key={area.key} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-sm">
                    <span className="w-20 shrink-0 text-muted-foreground">{area.label}</span>
                    <span className="tabular w-24 shrink-0">
                      {area.scheduled === 0 ? "—" : `${area.completed} of ${area.scheduled}`}
                    </span>
                    <span className="tabular w-12 shrink-0 text-right text-muted-foreground">
                      {area.rate === null ? "n/a" : `${area.rate}%`}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {area.scheduled === 0 ? "nothing scheduled" : ""}
                    </span>
                  </div>
                ))}
              </div>

              <div className="grid gap-2 text-xs text-muted-foreground sm:grid-cols-2">
                <p>
                  <span className="font-medium text-foreground">Rest days:</span> {review.restDays} of{" "}
                  {review.totalDays} — no requirements scheduled.
                </p>
                <p>
                  <span className="font-medium text-foreground">Training:</span>{" "}
                  {review.workouts.completed} workouts, {formatDuration(review.workouts.minutes)}.
                </p>
                <p>
                  <span className="font-medium text-foreground">Nutrition:</span> logged on{" "}
                  {review.nutrition.loggedDays} of {review.totalDays} days
                  {review.nutrition.averageCalories !== null
                    ? `, averaging ${formatNumber(review.nutrition.averageCalories)} kcal`
                    : ""}
                  .
                </p>
                <p>
                  <span className="font-medium text-foreground">Strongest area:</span>{" "}
                  {review.strongest
                    ? `${review.strongest.label} at ${review.strongest.rate}%`
                    : "nothing scheduled yet"}
                  .
                </p>
              </div>

              <p className="rounded-lg bg-muted/60 px-3 py-2 text-sm">
                <span className="font-medium">Focus for next week:</span> {review.focus}
              </p>

              {review.notes.length > 0 && (
                <details className="rounded-lg border">
                  <summary className="cursor-pointer px-3 py-2 text-xs font-medium">
                    Notes from this week ({review.notes.length})
                  </summary>
                  <ul className="space-y-2 border-t p-3">
                    {review.notes.map((note) => (
                      <li key={note.date} className="text-xs">
                        <span className="font-medium">{formatDay(note.date, "EEE, MMM d")}</span>
                        <p className="whitespace-pre-wrap text-muted-foreground">{note.content}</p>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>

            {insights.length === 0 ? (
              <p className="rounded-lg border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
                Track a few days and this fills in with real observations.
              </p>
            ) : (
              <div className="space-y-2">
                {insights.map((insight) => (
                  <div
                    key={insight.id}
                    className={cn(
                      "flex items-start gap-3 rounded-lg border border-l-[3px] px-3 py-2.5",
                      insight.tone === "positive"
                        ? "border-l-emerald-500 bg-emerald-500/[0.04]"
                        : insight.tone === "attention"
                          ? "border-l-amber-500 bg-amber-500/[0.04]"
                          : "border-l-border",
                    )}
                  >
                    {insight.tone === "positive" ? (
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-500" />
                    ) : insight.tone === "attention" ? (
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
                    ) : (
                      <TrendingUp className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                    )}
                    <div className="min-w-0">
                      <p className="text-sm font-medium">{insight.title}</p>
                      <p className="text-xs text-muted-foreground">{insight.detail}</p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </SectionCard>

          <ObservationsCard
            observations={anomalies.report.observations}
            ready={anomalies.report.ready}
            muted={Object.entries(anomalies.preferences)
              .filter(([, preference]) => preference?.muted)
              .map(([category]) => category as never)}
          />

          <CorrelationsCard report={correlations} />

          <SectionCard
            title="Body weight"
            icon={Scale}
            accent="text-domain-health"
            description={`Raw entries with a 7-day average (${weightUnit})`}
          >
            <TrendLineChart
              data={weightData}
              unit={` ${weightUnit}`}
              lines={[
                { dataKey: "weight", name: "Weight", color: "hsl(var(--domain-health) / 0.45)" },
                { dataKey: "average", name: "7-day avg", color: "hsl(var(--domain-health))" },
              ]}
            />
          </SectionCard>

          <div className="grid gap-6 md:grid-cols-2">
            <SectionCard title="Steps" icon={Activity} accent="text-emerald-500">
              <TrendAreaChart
                data={stepsData}
                dataKey="steps"
                color="hsl(var(--domain-habit))"
                goal={stepGoal}
                height={170}
              />
            </SectionCard>

            <SectionCard title="Sleep & resting HR" icon={Moon} accent="text-domain-planner">
              <TrendLineChart
                data={sleepData}
                height={170}
                lines={[
                  { dataKey: "sleep", name: "Sleep (h)", color: "hsl(var(--domain-planner))" },
                  { dataKey: "hr", name: "Resting HR", color: "hsl(var(--destructive))" },
                ]}
              />
            </SectionCard>
          </div>
        </div>

        <div className="min-w-0 space-y-6">
          <SectionCard title="Focus next" icon={Lightbulb} accent="text-amber-500">
            <p className="rounded-lg bg-amber-500/10 px-3 py-3 text-sm">{focus}</p>
          </SectionCard>

          <SectionCard title="Log health data" icon={HeartPulse} accent="text-domain-health">
            <MetricEntry date={date} unitSystem={user.unitSystem} />
            <p className="mt-3 text-xs text-muted-foreground">
              Entries are stored per day and per source, so an Apple Health import can be added later
              without overwriting anything you typed by hand.
            </p>
          </SectionCard>

          <SectionCard title="Latest readings" icon={Activity} accent="text-domain-health">
            <div className="space-y-2 text-sm">
              <Reading
                label="Body weight"
                value={latestWeight !== null ? `${formatNumber(latestWeight, 1)} ${weightUnit}` : "—"}
              />
              <Reading
                label="Steps"
                value={latestSteps !== null ? formatNumber(latestSteps) : "—"}
                goal={stepGoal > 0 ? `goal ${formatNumber(stepGoal)}` : undefined}
              />
              <Reading
                label="Sleep"
                value={latestSleep !== null ? `${formatNumber(latestSleep, 1)} h` : "—"}
                goal={sleepGoal > 0 ? `goal ${formatNumber(sleepGoal, 1)} h` : undefined}
              />
              <Reading
                label="Resting HR"
                value={latestHr !== null ? `${formatNumber(latestHr)} bpm` : "—"}
              />
            </div>
          </SectionCard>

          <SectionCard title="Habit leaderboard" icon={TrendingUp} accent="text-domain-habit">
            {ranked.length === 0 ? (
              <p className="text-sm text-muted-foreground">No habits yet.</p>
            ) : (
              <div className="space-y-1.5">
                {ranked.slice(0, 6).map((habit) => (
                  <div key={habit.id} className="flex items-center gap-2 text-sm">
                    <span className="min-w-0 flex-1 truncate">{habit.name}</span>
                    <Badge variant="muted" className="shrink-0 text-[10px]">
                      {habit.completionRate}%
                    </Badge>
                    <span className="tabular w-10 shrink-0 text-right text-xs text-orange-700 dark:text-orange-400">
                      🔥 {habit.streak}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </SectionCard>
        </div>
      </div>
    </div>
  );
}

function Reading({ label, value, goal }: { label: string; value: string; goal?: string }) {
  return (
    <div className="flex items-center justify-between border-b pb-1.5 last:border-0">
      <div>
        <p className="text-muted-foreground">{label}</p>
        {goal && <p className="text-[10px] text-muted-foreground">{goal}</p>}
      </div>
      <span className="tabular font-medium">{value}</span>
    </div>
  );
}

function ReviewTally({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg bg-muted/50 px-3 py-2 text-center">
      <p className="tabular text-lg font-semibold leading-none">{value}</p>
      <p className="mt-1 text-[10px] uppercase tracking-wide text-muted-foreground">{label}</p>
    </div>
  );
}
