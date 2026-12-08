"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Camera, ImagePlus, Loader2, Plus, Search, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { FoodPicker } from "@/components/nutrition/food-picker";
import { Badge } from "@/components/ui/badge";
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { MEAL_TYPE_META, MEAL_TYPES, type MealType } from "@/lib/enums";
import { compressImage, ImageDecodeError, MODEL_IMAGE, RECORD_IMAGE } from "@/lib/image-compress";
import { nutrientSnapshotFor } from "@/lib/logic/nutrition";
import {
  CONFIDENCE_LABELS,
  fitAmountToFood,
  type PlateConfidence,
} from "@/lib/logic/plate";
import { availableUnits, UNIT_META, type AnyServingUnit } from "@/lib/logic/servings";
import { cn, formatNumber } from "@/lib/utils";
import type { FoodResultView } from "@/server/actions/food-search";
import { logFood } from "@/server/actions/nutrition";
import { logPlateItems } from "@/server/actions/plate";
import type { PlateResponse, PlateReviewItem } from "@/server/nutrition/plate-scans";

import { useAddIntent } from "./use-add-intent";

/**
 * "Snap a plate": photo → Claude's estimate of the items and portions →
 * this review sheet, where every row's food, amount and unit can be changed,
 * removed or added to → Log. Nothing is written before Log. Without an
 * Anthropic key (or when the reader fails) the same sheet opens empty for
 * adding the foods by hand.
 */

interface Row {
  key: number;
  /** Position in the original estimate (stable idempotency key); manual rows get 50+. */
  row: number;
  estimate: { name: string; description: string | null; confidence: PlateConfidence; portionMissing: boolean } | null;
  grams: number | null;
  candidates: FoodResultView[];
  food: FoodResultView | null;
  quantity: string;
  unit: AnyServingUnit;
  searching: boolean;
}

type Failure = { ok: false; reason?: string; error: string };

const CONFIDENCE_TONE: Record<PlateConfidence, string> = {
  high: "border-emerald-500/40 text-emerald-700 dark:text-emerald-400",
  medium: "border-amber-500/40 text-amber-700 dark:text-amber-400",
  low: "border-rose-500/40 text-rose-700 dark:text-rose-400",
};

function unitsFor(food: FoodResultView | null): AnyServingUnit[] {
  return food ? availableUnits(food) : ["serving"];
}

function rowFromItem(item: PlateReviewItem, index: number): Row {
  const food = item.candidates[0] ?? null;
  const amount = food ? fitAmountToFood(item, food) : { quantity: item.quantity, unit: item.unit };
  return {
    key: index,
    row: index,
    estimate: {
      name: item.name,
      description: item.description,
      confidence: item.confidence,
      portionMissing: item.portionMissing,
    },
    grams: item.grams,
    candidates: item.candidates,
    food,
    quantity: String(amount.quantity),
    unit: amount.unit,
    searching: food === null,
  };
}

export function PlatePhotoButton({ date, defaultMealType }: { date: string; defaultMealType: MealType }) {
  const [open, setOpen] = React.useState(false);
  useAddIntent("plate", () => setOpen(true));
  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        <Camera /> Snap a plate
      </Button>
      {open && <PlatePhotoDialog date={date} defaultMealType={defaultMealType} onClose={() => setOpen(false)} />}
    </>
  );
}

function PlatePhotoDialog({
  date,
  defaultMealType,
  onClose,
}: {
  date: string;
  defaultMealType: MealType;
  onClose: () => void;
}) {
  const router = useRouter();
  const [photo, setPhoto] = React.useState<{ file: File; url: string } | null>(null);
  const [recordUrl, setRecordUrl] = React.useState<string | null>(null);
  const [phase, setPhase] = React.useState<"pick" | "preparing" | "reading" | "review">("pick");
  const [error, setError] = React.useState<string | null>(null);
  const [scanId, setScanId] = React.useState<string | null>(null);
  const [note, setNote] = React.useState<string | null>(null);
  const [notFood, setNotFood] = React.useState<string | null>(null);
  const [rows, setRows] = React.useState<Row[]>([]);
  const [mealType, setMealType] = React.useState<MealType>(defaultMealType);
  const [pending, startTransition] = React.useTransition();
  const nextKey = React.useRef(100);
  // Manual rows when there's no scan: one key per opening, so a retry can't double-log.
  const manualBatch = React.useRef(`m${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`);

  React.useEffect(
    () => () => {
      if (photo) URL.revokeObjectURL(photo.url);
    },
    [photo],
  );
  React.useEffect(
    () => () => {
      if (recordUrl) URL.revokeObjectURL(recordUrl);
    },
    [recordUrl],
  );

  async function read() {
    if (!photo) return;
    setError(null);
    setPhase("preparing");
    let form: FormData;
    try {
      const [small, record] = await Promise.all([
        compressImage(photo.file, MODEL_IMAGE),
        compressImage(photo.file, RECORD_IMAGE),
      ]);
      form = new FormData();
      form.append("photo", small, "plate.jpg");
      form.append("record", record, "record.jpg");
      setRecordUrl(URL.createObjectURL(record));
    } catch (problem) {
      setPhase("pick");
      setError(problem instanceof ImageDecodeError ? problem.message : "This photo couldn't be prepared. Try another one.");
      return;
    }

    setPhase("reading");
    let result: PlateResponse | Failure;
    try {
      const response = await fetch("/api/nutrition/plate", { method: "POST", body: form });
      result = (await response
        .json()
        .catch(() => ({ ok: false, error: `The photo reader answered ${response.status}.` }))) as PlateResponse | Failure;
    } catch {
      result = { ok: false, error: "Couldn't reach the server. Check your connection, or add the foods by hand." };
    }
    if (!result.ok) {
      setPhase("pick");
      setError(result.error);
      return;
    }
    setScanId(result.scanId);
    setNote(result.note);
    setNotFood(result.notFood);
    setRows(result.items.map(rowFromItem));
    setPhase("review");
  }

  function byHand() {
    setError(null);
    setPhase("review");
    if (rows.length === 0) addRow();
  }

  function update(key: number, patch: Partial<Row>) {
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  }

  function choose(key: number, food: FoodResultView) {
    setRows((current) =>
      current.map((row) => {
        if (row.key !== key) return row;
        const quantity = Number(row.quantity) || 1;
        const amount = row.estimate
          ? fitAmountToFood({ quantity, unit: row.unit, grams: row.grams }, food)
          : fitAmountToFood({ quantity: 1, unit: "serving", grams: null }, food);
        const known = row.candidates.some((candidate) => candidate.id === food.id && candidate.externalId === food.externalId);
        return {
          ...row,
          food,
          candidates: known ? row.candidates : [food, ...row.candidates].slice(0, 4),
          quantity: String(amount.quantity),
          unit: amount.unit,
          searching: false,
        };
      }),
    );
  }

  function addRow() {
    const key = nextKey.current++;
    setRows((current) => [
      ...current,
      {
        key,
        row: 50 + current.filter((row) => row.estimate === null).length,
        estimate: null,
        grams: null,
        candidates: [],
        food: null,
        quantity: "1",
        unit: "serving",
        searching: true,
      },
    ]);
  }

  const ready = rows.filter((row) => row.food && Number(row.quantity) > 0);
  const blocked = rows.some((row) => !row.food || !(Number(row.quantity) > 0));
  const totals = ready.reduce(
    (sum, row) => {
      const snapshot = nutrientSnapshotFor(row.food as FoodResultView, Number(row.quantity), row.unit);
      return {
        calories: sum.calories + snapshot.macros.calories,
        protein: sum.protein + snapshot.macros.protein,
      };
    },
    { calories: 0, protein: 0 },
  );

  function log() {
    if (ready.length === 0 || blocked) return;
    const items = ready.map((row) => ({
      row: row.row,
      foodItemId: row.food?.id ?? undefined,
      provider: row.food?.id ? undefined : row.food?.provider,
      externalId: row.food?.id ? undefined : row.food?.externalId ?? undefined,
      quantity: Number(row.quantity),
      unit: row.unit,
    }));
    startTransition(async () => {
      let logged = 0;
      let failures: string[] = [];
      if (scanId) {
        const result = await logPlateItems({ scanId, date, mealType, items });
        if (!result.ok) return void toast.error(result.error);
        logged = result.data.logged;
        failures = result.data.failed.map((entry) => entry.error);
      } else {
        for (const item of items) {
          const result = await logFood({
            date,
            mealType,
            foodItemId: item.foodItemId,
            provider: item.provider,
            externalId: item.externalId,
            quantity: item.quantity,
            unit: item.unit,
            idempotencyKey: `plate:${manualBatch.current}:${item.row}`,
          });
          if (result.ok) logged += 1;
          else failures.push(result.error);
        }
      }
      if (logged > 0) {
        toast.success(`Logged ${logged} item${logged === 1 ? "" : "s"} to ${MEAL_TYPE_META[mealType].label}`);
        router.refresh();
      }
      if (failures.length > 0) {
        toast.error(failures[0]);
        return;
      }
      onClose();
    });
  }

  const busy = phase === "preparing" || phase === "reading";

  return (
    <Dialog open onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Snap a plate</DialogTitle>
          <DialogDescription>
            {phase === "review"
              ? "Estimates from the photo — check each food and amount. Nothing is logged until you tap Log."
              : "Take a photo of your meal from above. Claude estimates what's on it; you check every item before logging."}
          </DialogDescription>
        </DialogHeader>

        {phase !== "review" ? (
          <div className="space-y-3">
            <label
              htmlFor="plate-photo-input"
              className={cn(
                "flex min-h-40 cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border-2 border-dashed p-4 text-center text-sm text-muted-foreground",
                photo && "border-solid p-0",
              )}
            >
              {photo ? (
                // eslint-disable-next-line @next/next/no-img-element -- local blob: preview
                <img src={photo.url} alt="Meal photo preview" className="max-h-64 w-full rounded-xl object-contain" />
              ) : (
                <>
                  <ImagePlus className="h-6 w-6" aria-hidden />
                  <span className="font-medium text-foreground">Take or choose a photo</span>
                  <span className="text-xs">The whole plate in frame, from above, in good light</span>
                </>
              )}
            </label>
            {/* No `capture`: iOS then offers both the camera and the library. */}
            <input
              id="plate-photo-input"
              type="file"
              accept="image/*"
              className="sr-only"
              aria-label="Meal photo"
              onChange={(event) => {
                const picked = event.target.files?.[0];
                event.target.value = "";
                if (!picked) return;
                setPhoto({ file: picked, url: URL.createObjectURL(picked) });
                setError(null);
              }}
            />
            {error && (
              <p role="alert" className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
                {error}
              </p>
            )}
            <p className="text-xs text-muted-foreground">
              Only this photo is sent to Anthropic to read it. A small copy is kept with the meal, and deleted after a
              day if you don&apos;t log it.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {recordUrl && (
              // eslint-disable-next-line @next/next/no-img-element -- local blob: the record copy
              <img src={recordUrl} alt="The meal photo" className="max-h-40 w-full rounded-xl object-cover" />
            )}
            {notFood && (
              <p role="alert" className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
                {notFood} Add foods by hand below, or retake the photo.
              </p>
            )}
            {note && <p className="rounded-lg border border-dashed px-3 py-2 text-sm">{note}</p>}

            <div className="space-y-1.5">
              <Label htmlFor="plate-meal">Meal</Label>
              <Select value={mealType} onValueChange={(value) => setMealType(value as MealType)}>
                <SelectTrigger id="plate-meal" className="h-11">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MEAL_TYPES.map((type) => (
                    <SelectItem key={type} value={type}>
                      {MEAL_TYPE_META[type].label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {rows.length === 0 && (
              <p className="rounded-lg border border-dashed px-3 py-4 text-center text-sm text-muted-foreground">
                No items yet. Add what you ate.
              </p>
            )}

            <ul className="space-y-2" aria-label="Items to log">
              {rows.map((row) => {
                const label = row.food?.name ?? row.estimate?.name ?? "New item";
                const units = unitsFor(row.food);
                const snapshot = row.food && Number(row.quantity) > 0
                  ? nutrientSnapshotFor(row.food, Number(row.quantity), row.unit)
                  : null;
                return (
                  <li key={row.key} className="space-y-2 rounded-xl border p-3">
                    <div className="flex items-start gap-2">
                      <div className="min-w-0 flex-1">
                        {row.estimate ? (
                          <>
                            <p className="break-words text-sm font-medium">{row.estimate.name}</p>
                            <div className="mt-1 flex flex-wrap items-center gap-1.5">
                              <Badge variant="outline" className={cn("text-[11px]", CONFIDENCE_TONE[row.estimate.confidence])}>
                                Estimate · {CONFIDENCE_LABELS[row.estimate.confidence]}
                              </Badge>
                              {row.estimate.portionMissing && (
                                <span className="text-xs text-amber-700 dark:text-amber-400">Portion not estimated — set it</span>
                              )}
                            </div>
                            {row.estimate.description && (
                              <p className="mt-1 break-words text-xs text-muted-foreground">{row.estimate.description}</p>
                            )}
                          </>
                        ) : (
                          <p className="text-sm font-medium">Added by you</p>
                        )}
                      </div>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="h-11 w-11 shrink-0"
                        aria-label={`Remove ${label}`}
                        onClick={() => setRows((current) => current.filter((entry) => entry.key !== row.key))}
                      >
                        <Trash2 />
                      </Button>
                    </div>

                    {row.candidates.length > 0 && !row.searching && (
                      <Select
                        value={row.food ? `${row.food.id ?? ""}|${row.food.externalId ?? ""}` : ""}
                        onValueChange={(value) => {
                          if (value === "search") return update(row.key, { searching: true });
                          const food = row.candidates.find(
                            (candidate) => `${candidate.id ?? ""}|${candidate.externalId ?? ""}` === value,
                          );
                          if (food) choose(row.key, food);
                        }}
                      >
                        <SelectTrigger className="h-11" aria-label={`Food for ${label}`}>
                          <SelectValue placeholder="Pick a food" />
                        </SelectTrigger>
                        <SelectContent>
                          {row.candidates.map((candidate) => (
                            <SelectItem
                              key={`${candidate.id ?? ""}|${candidate.externalId ?? ""}`}
                              value={`${candidate.id ?? ""}|${candidate.externalId ?? ""}`}
                            >
                              {candidate.name}
                              {candidate.brand ? ` · ${candidate.brand}` : ""}
                            </SelectItem>
                          ))}
                          <SelectItem value="search">Search for another food…</SelectItem>
                        </SelectContent>
                      </Select>
                    )}

                    {row.searching ? (
                      <div className="space-y-1">
                        {row.estimate && row.candidates.length === 0 && (
                          <p className="text-xs text-muted-foreground">
                            <Search className="mr-1 inline h-3 w-3" aria-hidden />
                            No match in your foods — search for {row.estimate.name}.
                          </p>
                        )}
                        <FoodPicker
                          date={date}
                          placeholder={row.estimate ? `Search: ${row.estimate.name}` : "Search foods…"}
                          onPick={(food) => choose(row.key, food)}
                        />
                        {row.food && (
                          <Button type="button" variant="ghost" size="sm" onClick={() => update(row.key, { searching: false })}>
                            Keep {row.food.name}
                          </Button>
                        )}
                      </div>
                    ) : null}

                    {row.food && (
                      <div className="flex items-center gap-2">
                        <Input
                          type="number"
                          inputMode="decimal"
                          enterKeyHint="done"
                          min={0}
                          step="any"
                          value={row.quantity}
                          onChange={(event) => update(row.key, { quantity: event.target.value })}
                          aria-label={`Amount of ${label}`}
                          className="h-11 w-24 text-base"
                        />
                        <Select value={row.unit} onValueChange={(value) => update(row.key, { unit: value as AnyServingUnit })}>
                          <SelectTrigger className="h-11 w-32" aria-label={`Unit for ${label}`}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {units.map((unit) => (
                              <SelectItem key={unit} value={unit}>
                                {UNIT_META[unit].plural}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <span className="ml-auto text-right text-sm tabular-nums text-muted-foreground">
                          {snapshot?.convertible ? `${formatNumber(snapshot.macros.calories, 0)} kcal` : "—"}
                        </span>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>

            <Button type="button" variant="outline" className="w-full" onClick={addRow}>
              <Plus /> Add an item
            </Button>
          </div>
        )}

        <DialogFooter>
          {phase === "review" ? (
            <>
              <Button onClick={log} disabled={pending || ready.length === 0 || blocked}>
                {pending && <Loader2 className="animate-spin" />}
                Log {ready.length} item{ready.length === 1 ? "" : "s"}
              </Button>
              {/* Above the button on a phone (the footer stacks reversed), left of it on wider screens. */}
              <p className="text-xs text-muted-foreground sm:order-first sm:mr-auto" aria-live="polite">
                {ready.length > 0
                  ? `About ${formatNumber(totals.calories, 0)} kcal · ${formatNumber(totals.protein, 0)} g protein`
                  : "Pick a food for each item"}
              </p>
            </>
          ) : (
            <>
              <Button onClick={read} disabled={!photo || busy}>
                {busy && <Loader2 className="animate-spin" />}
                {phase === "preparing" ? "Preparing…" : phase === "reading" ? "Reading the plate…" : "Read the plate"}
              </Button>
              <Button variant="outline" onClick={byHand} disabled={busy}>
                Add foods by hand
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
