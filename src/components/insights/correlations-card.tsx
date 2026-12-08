import { ArrowDownRight, ArrowUpRight, Hourglass, Waypoints } from "lucide-react";
import Link from "next/link";

import { SectionCard } from "@/components/shared/section-card";
import { Progress } from "@/components/ui/progress";
import {
  CORRELATION_VARIABLES,
  MIN_PAIRED_OBSERVATIONS,
  type CorrelationFinding,
  type CorrelationReport,
  type PendingPair,
  describeEvidence,
  describeFinding,
  describePair,
  describeSplit,
} from "@/lib/logic/correlations";

/** Pending pairs shown before the rest fold away (phones scroll enough). */
const PENDING_SHOWN = 3;

/**
 * The correlation findings, rendered exactly as the engine's honesty rules
 * demand: correlational sentences with effect size, sample size and window
 * on every finding; why each pair is checked at all; links into the
 * underlying data; and an explicit "not enough data yet" progress row for
 * every pair still below the floor instead of fabricated insight.
 * Suppressed pairs are simply absent — no hedged almost-findings.
 */
export function CorrelationsCard({ report }: { report: CorrelationReport }) {
  const total = report.tested + report.pending.length;
  // Closest to the floor first, so "what is still needed" reads concretely.
  const pending = [...report.pending].sort((a, b) => b.n - a.n || a.id.localeCompare(b.id));
  return (
    <SectionCard
      title="Patterns in your data"
      icon={Waypoints}
      accent="text-domain-goal"
      description={`Associations across your last ${report.windowDays} days — correlational only, never causal. Shown only when significant after correction across all ${total} candidate pairs.`}
    >
      <div className="space-y-3">
        {report.findings.length > 0 ? (
          <ul className="space-y-2" aria-label="Patterns found">
            {report.findings.map((finding) => (
              <FindingCard key={finding.id} finding={finding} windowDays={report.windowDays} />
            ))}
          </ul>
        ) : (
          <p className="rounded-lg border border-dashed px-4 py-4 text-sm text-muted-foreground">
            {report.tested > 0
              ? `${report.tested} candidate ${report.tested === 1 ? "pair has" : "pairs have"} enough data, but no association is strong enough to clear the significance bar right now — nothing is shown rather than showing weak patterns.`
              : `Not enough data yet. Each pattern needs ${MIN_PAIRED_OBSERVATIONS} days where both measurements exist; keep logging and this fills in on its own.`}
          </p>
        )}

        {pending.length > 0 && (
          <section aria-labelledby="pending-pairs" className="space-y-2">
            <h3 id="pending-pairs" className="flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
              <Hourglass className="h-3.5 w-3.5" aria-hidden />
              Still collecting · {pending.length} {pending.length === 1 ? "pair" : "pairs"}
            </h3>
            <ul className="space-y-2">
              {pending.slice(0, PENDING_SHOWN).map((pair) => (
                <PendingRow key={pair.id} pair={pair} />
              ))}
            </ul>
            {pending.length > PENDING_SHOWN && (
              <details className="group rounded-lg">
                <summary className="flex min-h-11 cursor-pointer items-center px-1 text-sm font-medium text-primary">
                  <span className="group-open:hidden">Show {pending.length - PENDING_SHOWN} more</span>
                  <span className="hidden group-open:inline">Show fewer</span>
                </summary>
                <ul className="space-y-2 pt-1">
                  {pending.slice(PENDING_SHOWN).map((pair) => (
                    <PendingRow key={pair.id} pair={pair} />
                  ))}
                </ul>
              </details>
            )}
          </section>
        )}
      </div>
    </SectionCard>
  );
}

function FindingCard({ finding, windowDays }: { finding: CorrelationFinding; windowDays: number }) {
  const x = CORRELATION_VARIABLES[finding.x];
  const y = CORRELATION_VARIABLES[finding.y];
  const split = describeSplit(finding);
  return (
    <li className="rounded-lg border border-l-[3px] border-l-domain-goal/60 px-3 py-2.5" data-finding={finding.id}>
      <div className="flex items-start gap-2">
        {finding.direction === "positive" ? (
          <ArrowUpRight className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        ) : (
          <ArrowDownRight className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        )}
        <div className="min-w-0 space-y-1">
          <p className="text-sm font-medium [overflow-wrap:anywhere]">{describeFinding(finding)}</p>
          {split && <p className="text-xs text-foreground/80">{split}</p>}
          <p className="text-xs text-muted-foreground">Why it&apos;s checked: {finding.reason}</p>
          <p className="tabular text-xs text-muted-foreground">{describeEvidence(finding, windowDays)}</p>
          <p className="text-xs">
            <span className="text-muted-foreground">Inspect: </span>
            <Link href={x.href} className="underline underline-offset-2 hover:text-foreground">
              {x.label}
            </Link>
            <span className="text-muted-foreground"> · </span>
            <Link href={y.href} className="underline underline-offset-2 hover:text-foreground">
              {y.label}
            </Link>
          </p>
        </div>
      </div>
    </li>
  );
}

function PendingRow({ pair }: { pair: PendingPair }) {
  const percent = Math.min(100, Math.round((pair.n / MIN_PAIRED_OBSERVATIONS) * 100));
  return (
    <li className="rounded-lg border border-dashed px-3 py-2.5" data-pending={pair.id}>
      <div className="flex items-baseline justify-between gap-3">
        <p className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">{describePair(pair)}</p>
        <span className="tabular shrink-0 text-xs text-muted-foreground">
          {pair.n} of {MIN_PAIRED_OBSERVATIONS} days
        </span>
      </div>
      <Progress value={percent} className="mt-2 h-1.5" indicatorClassName="bg-domain-goal/70" />
      <p className="mt-1.5 text-xs text-muted-foreground">{pair.reason}</p>
    </li>
  );
}
