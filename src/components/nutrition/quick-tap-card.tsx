"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Coffee, Droplets, Loader2, Plus, Settings2, Trash2, Undo2 } from "lucide-react";
import { toast } from "sonner";

import { SectionCard } from "@/components/shared/section-card";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatMinute, type QuickTapKind, type QuickTapPreset, type QuickTapPresets } from "@/lib/logic/quick-tap";
import { cn, formatNumber, pct } from "@/lib/utils";
import { logQuickTap, saveQuickTapPresets, undoQuickTap } from "@/server/actions/quick-tap";
import type { QuickTapView } from "@/server/nutrition/meal-helpers";

function newKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Water and caffeine, one tap each. Each press gets its own idempotency key
 * up front, so a retried request never logs twice, and the newest tap can be
 * undone from the toast or the Undo button. Totals update optimistically and
 * reconcile with the server on refresh.
 */
export function QuickTapCard({ view, compact = false }: { view: QuickTapView; compact?: boolean }) {
  const router = useRouter();
  const [pending, setPending] = React.useState<string | null>(null);
  const [optimistic, setOptimistic] = React.useState<{ water: number; caffeine: number }>({ water: 0, caffeine: 0 });
  const [editing, setEditing] = React.useState(false);
  const [, startTransition] = React.useTransition();

  // Server data arrived: the optimistic deltas are now part of the totals.
  // (Reset while rendering, keyed on the new view — no effect round-trip.)
  const [seenView, setSeenView] = React.useState(view);
  if (seenView !== view) {
    setSeenView(view);
    setOptimistic({ water: 0, caffeine: 0 });
  }

  const water = view.water.total + optimistic.water;
  const caffeine = view.caffeine.total + optimistic.caffeine;
  const lastTap = view.taps[0] ?? null;

  function undo(id: string) {
    startTransition(async () => {
      const result = await undoQuickTap(id);
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      toast.success("Undone");
      router.refresh();
    });
  }

  function tap(kind: QuickTapKind, preset: QuickTapPreset, index: number) {
    const key = newKey();
    const id = `${kind}-${index}`;
    setPending(id);
    setOptimistic((current) => ({ ...current, [kind]: current[kind] + preset.amount }));
    startTransition(async () => {
      let result = await logQuickTap({ date: view.date, kind, amount: preset.amount, idempotencyKey: key }).catch(
        () => null,
      );
      // One retry with the SAME key: if the first request did land, the
      // second is a no-op rather than a second glass of water.
      if (!result) {
        result = await logQuickTap({ date: view.date, kind, amount: preset.amount, idempotencyKey: key }).catch(
          () => null,
        );
      }
      setPending(null);
      if (!result || !result.ok) {
        setOptimistic((current) => ({ ...current, [kind]: current[kind] - preset.amount }));
        toast.error(result && !result.ok ? result.error : "Couldn't save that — check your connection.");
        return;
      }
      const tapId = result.data.id;
      toast.success(kind === "water" ? `${preset.amount} ml water` : `${preset.label} · ${preset.amount} mg caffeine`, {
        action: { label: "Undo", onClick: () => undo(tapId) },
      });
      router.refresh();
    });
  }

  return (
    <SectionCard
      title="Water & caffeine"
      icon={Droplets}
      accent="text-sky-500"
      action={
        <div className="flex items-center gap-1">
          {lastTap && (
            <Button variant="ghost" size="sm" onClick={() => undo(lastTap.id)} aria-label="Undo last tap">
              <Undo2 /> Undo
            </Button>
          )}
          <Button variant="ghost" size="icon" onClick={() => setEditing(true)} aria-label="Edit quick-tap buttons">
            <Settings2 />
          </Button>
        </div>
      }
    >
      <div className={cn("grid gap-4", !compact && "sm:grid-cols-2")}>
        <div className="space-y-2" data-quick-tap="water">
          <div className="flex items-baseline justify-between gap-2">
            <p className="flex items-center gap-1.5 text-sm font-medium">
              <Droplets className="h-4 w-4 text-sky-500" aria-hidden /> Water
            </p>
            <p className="tabular text-sm" aria-live="polite">
              <span className="font-semibold">{formatNumber(water)}</span>
              <span className="text-muted-foreground">
                {view.water.goal ? ` / ${formatNumber(view.water.goal)} ml` : " ml"}
              </span>
            </p>
          </div>
          {view.water.goal ? (
            <div className="h-2 overflow-hidden rounded-full bg-secondary" aria-hidden>
              <div className="h-full rounded-full bg-sky-500 transition-all motion-reduce:transition-none" style={{ width: `${pct(water, view.water.goal)}%` }} />
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {view.presets.water.map((preset, index) => (
              <Button
                key={`${preset.label}-${index}`}
                variant="outline"
                className="h-11 min-w-[5.5rem] flex-1 md:h-9"
                onClick={() => tap("water", preset, index)}
                disabled={pending === `water-${index}`}
                aria-label={`Log ${preset.amount} ml of water`}
              >
                {pending === `water-${index}` ? <Loader2 className="animate-spin" /> : <Plus />}
                {preset.label.replace(/^\+\s*/, "")}
              </Button>
            ))}
          </div>
        </div>

        <div className="space-y-2" data-quick-tap="caffeine">
          <div className="flex items-baseline justify-between gap-2">
            <p className="flex items-center gap-1.5 text-sm font-medium">
              <Coffee className="h-4 w-4 text-amber-600" aria-hidden /> Caffeine
            </p>
            <p className="tabular text-sm" aria-live="polite">
              <span className="font-semibold">{formatNumber(caffeine)}</span>
              <span className="text-muted-foreground"> mg today</span>
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {view.presets.caffeine.map((preset, index) => (
              <Button
                key={`${preset.label}-${index}`}
                variant="outline"
                className="h-11 min-w-[6.5rem] flex-1 md:h-9"
                onClick={() => tap("caffeine", preset, index)}
                disabled={pending === `caffeine-${index}`}
                aria-label={`Log ${preset.label}, ${preset.amount} mg caffeine`}
              >
                {pending === `caffeine-${index}` ? <Loader2 className="animate-spin" /> : null}
                {preset.label}
                <span className="tabular text-xs text-muted-foreground">{preset.amount}</span>
              </Button>
            ))}
          </div>
          {view.caffeine.note && <p className="text-xs text-muted-foreground">{view.caffeine.note}</p>}
        </div>
      </div>

      {editing && <PresetsDialog onOpenChange={setEditing} presets={view.presets} />}
    </SectionCard>
  );
}

function minuteToTime(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

/** Mounted only while open, so each opening starts from the saved presets. */
function PresetsDialog({
  onOpenChange,
  presets,
}: {
  onOpenChange: (open: boolean) => void;
  presets: QuickTapPresets;
}) {
  const router = useRouter();
  const [draft, setDraft] = React.useState(presets);
  const [saving, startSaving] = React.useTransition();

  function update(kind: QuickTapKind, index: number, patch: Partial<QuickTapPreset>) {
    setDraft((current) => ({
      ...current,
      [kind]: current[kind].map((preset, i) => (i === index ? { ...preset, ...patch } : preset)),
    }));
  }

  function save() {
    startSaving(async () => {
      const result = await saveQuickTapPresets(draft);
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      toast.success("Buttons saved");
      onOpenChange(false);
      router.refresh();
    });
  }

  const section = (kind: QuickTapKind, unit: string) => (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">{kind === "water" ? "Water buttons" : "Caffeine buttons"}</legend>
      {draft[kind].map((preset, index) => (
        <div key={index} className="flex items-end gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <Label htmlFor={`${kind}-label-${index}`} className="sr-only">Name</Label>
            <Input
              id={`${kind}-label-${index}`}
              value={preset.label}
              maxLength={24}
              autoCapitalize="sentences"
              enterKeyHint="next"
              onChange={(event) => update(kind, index, { label: event.target.value })}
              aria-label={`${kind} button ${index + 1} name`}
            />
          </div>
          <div className="w-28 space-y-1">
            <Label htmlFor={`${kind}-amount-${index}`} className="sr-only">Amount ({unit})</Label>
            <Input
              id={`${kind}-amount-${index}`}
              type="number"
              inputMode="numeric"
              min={1}
              value={Number.isFinite(preset.amount) ? preset.amount : ""}
              onChange={(event) => update(kind, index, { amount: Math.round(Number(event.target.value)) })}
              aria-label={`${kind} button ${index + 1} amount in ${unit}`}
            />
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="shrink-0"
            disabled={draft[kind].length <= 1}
            onClick={() => setDraft((current) => ({ ...current, [kind]: current[kind].filter((_, i) => i !== index) }))}
            aria-label={`Remove ${preset.label || "button"}`}
          >
            <Trash2 />
          </Button>
        </div>
      ))}
      {draft[kind].length < 6 && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() =>
            setDraft((current) => ({
              ...current,
              [kind]: [...current[kind], kind === "water" ? { label: "+330 ml", amount: 330 } : { label: "Tea", amount: 47 }],
            }))
          }
        >
          <Plus /> Add a button
        </Button>
      )}
    </fieldset>
  );

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Quick-tap buttons</DialogTitle>
          <DialogDescription>Amounts are ml for water and mg for caffeine.</DialogDescription>
        </DialogHeader>
        <div className="space-y-5">
          {section("water", "ml")}
          {section("caffeine", "mg")}
          <div className="space-y-1">
            <Label htmlFor="late-caffeine">Note caffeine after</Label>
            <Input
              id="late-caffeine"
              type="time"
              value={minuteToTime(draft.lateCaffeineMinute)}
              onChange={(event) => {
                const [h, m] = event.target.value.split(":").map(Number);
                if (Number.isFinite(h) && Number.isFinite(m)) setDraft((current) => ({ ...current, lateCaffeineMinute: h * 60 + m }));
              }}
              className="w-36"
            />
            <p className="text-xs text-muted-foreground">
              Caffeine logged after {formatMinute(draft.lateCaffeineMinute)} gets a short note — nothing more.
            </p>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={save} disabled={saving}>
            {saving && <Loader2 className="animate-spin" />} Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
