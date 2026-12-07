"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, CircleHelp, Info, Loader2, Plus, Trash2, XCircle } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { MEAL_TYPE_META, MEAL_TYPES, type MealType } from "@/lib/enums";
import { EXTRA_NUTRIENTS, NUTRIENT_LABELS, NUTRIENT_UNITS, type CoreNutrient, type ExtraNutrient } from "@/lib/logic/food";
import {
  CAPTURE_SOURCE_LABELS,
  checkFoodDraft,
  flagsByField,
  hasBlockingFlags,
  type CaptureSource,
  type DraftField,
  type DraftFlag,
  type FoodDraft,
} from "@/lib/logic/label-scan";
import { ALL_SERVING_UNITS, servingOptionsFor, type NutrientBasis } from "@/lib/logic/servings";
import { cn } from "@/lib/utils";
import { deleteFoodItem, saveScannedFood } from "@/server/actions/nutrition";

/**
 * The review screen every Quick Add path ends on — barcode hit, label photo,
 * or by hand. Nothing is saved until the user taps Save; there is no
 * auto-save anywhere in the flow.
 *
 * Flags come from two places and are shown on the field they concern:
 *  * extraction flags (how the label was READ: low-confidence digits, unit
 *    conversions, rows that couldn't be used) — an "uncertain" flag clears
 *    once the user edits that field, because they have now checked it;
 *  * sanity checks on the numbers (calories vs 4/4/9 macro maths, sub-totals
 *    exceeding totals, negatives) — re-run on every edit, so a fixed digit
 *    clears its own warning. Mismatches are flagged, never auto-corrected.
 */

export interface ReviewState {
  draft: FoodDraft;
  extractionFlags: DraftFlag[];
  captureSource: CaptureSource;
  labelScanId: string | null;
  /** The photo shown beside the form: a local preview, or the stored scan. */
  photoUrl: string | null;
  /** Set when re-editing one of the user's own foods (a re-scan). */
  editingId: string | null;
  /** A one-line note from the extraction ("only partly read"…). */
  note: string | null;
}

/** Label-panel rows, in label order — each lands in a core or an extra nutrient. */
const PANEL_ROWS: Array<{ key: CoreNutrient | ExtraNutrient; label: string; indent?: boolean }> = [
  { key: "calories", label: "Calories (kcal)" },
  { key: "fat", label: "Total fat (g)" },
  { key: "saturatedFat", label: "Saturated fat (g)", indent: true },
  { key: "transFat", label: "Trans fat (g)", indent: true },
  { key: "cholesterol", label: "Cholesterol (mg)" },
  { key: "sodium", label: "Sodium (mg)" },
  { key: "carbs", label: "Total carbs (g)" },
  { key: "fiber", label: "Fiber (g)", indent: true },
  { key: "sugar", label: "Total sugars (g)", indent: true },
  { key: "addedSugar", label: "Added sugars (g)", indent: true },
  { key: "protein", label: "Protein (g)" },
];
const PANEL_KEYS = new Set<string>(PANEL_ROWS.map((row) => row.key));
const CORE_KEYS = new Set<string>(["calories", "protein", "carbs", "fat", "fiber", "sugar", "sodium"]);

function newIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

function microLabel(key: ExtraNutrient): string {
  const unit = NUTRIENT_UNITS[key] === "µg" ? "mcg" : NUTRIENT_UNITS[key];
  return `${NUTRIENT_LABELS[key] ?? key} (${unit})`;
}

export function FoodReviewForm({
  initial,
  date,
  defaultMealType,
  onSaved,
  onBack,
}: {
  initial: ReviewState;
  date: string;
  defaultMealType: MealType;
  onSaved: () => void;
  onBack: () => void;
}) {
  const router = useRouter();
  const [draft, setDraft] = React.useState<FoodDraft>(initial.draft);
  const [touched, setTouched] = React.useState<Set<string>>(() => new Set());
  const [pending, startTransition] = React.useTransition();
  const [logIt, setLogIt] = React.useState(!initial.editingId);
  const [mealType, setMealType] = React.useState<MealType>(defaultMealType);
  const [quantity, setQuantity] = React.useState(1);
  const [logUnit, setLogUnit] = React.useState<string>("");
  const [idempotencyKey] = React.useState(newIdempotencyKey);
  const [addingMicro, setAddingMicro] = React.useState<ExtraNutrient | "">("");

  const checks = React.useMemo(() => checkFoodDraft(draft), [draft]);
  const shownExtraction = initial.extractionFlags.filter(
    (flag) => !(flag.level === "uncertain" && touched.has(flag.field)),
  );
  const allFlags = [...checks, ...shownExtraction];
  const byField = flagsByField(allFlags);
  const blocking = hasBlockingFlags(checks);
  const generalFlags = byField.get("label") ?? [];

  // What the log step can offer: the same serving options the log dialog uses.
  const servingOptions = React.useMemo(
    () =>
      draft.servingSize && draft.servingSize > 0
        ? servingOptionsFor({
            basis: draft.basis,
            servingSize: draft.servingSize,
            servingUnit: draft.servingUnit,
            servingLabel: draft.servingLabel || null,
          })
        : [],
    [draft.basis, draft.servingSize, draft.servingUnit, draft.servingLabel],
  );
  const effectiveLogUnit = servingOptions.some((option) => option.unit === logUnit)
    ? logUnit
    : (servingOptions[0]?.unit ?? "g");

  function touch(field: string) {
    setTouched((current) => (current.has(field) ? current : new Set(current).add(field)));
  }

  function setField<K extends keyof FoodDraft>(key: K, value: FoodDraft[K]) {
    touch(key);
    setDraft((current) => ({ ...current, [key]: value }));
  }

  function setNutrient(key: CoreNutrient | ExtraNutrient, value: number | null) {
    touch(key);
    setDraft((current) => {
      if (CORE_KEYS.has(key)) {
        return { ...current, nutrients: { ...current.nutrients, [key]: value } };
      }
      const extras = { ...current.extras };
      if (value === null) delete extras[key as ExtraNutrient];
      else extras[key as ExtraNutrient] = value;
      return { ...current, extras };
    });
  }

  function valueOf(key: CoreNutrient | ExtraNutrient): number | null {
    if (CORE_KEYS.has(key)) return draft.nutrients[key as CoreNutrient];
    return draft.extras[key as ExtraNutrient] ?? null;
  }

  const microKeys = (Object.keys(draft.extras) as ExtraNutrient[]).filter((key) => !PANEL_KEYS.has(key));
  const addableMicros = EXTRA_NUTRIENTS.filter(
    (key) => !PANEL_KEYS.has(key) && !(key in draft.extras) && key !== "alcohol",
  );

  function save() {
    if (blocking || draft.nutrients.calories === null || !draft.servingSize) return;
    startTransition(async () => {
      const extras = Object.fromEntries(
        Object.entries(draft.extras).filter(([, value]) => typeof value === "number" && value >= 0),
      );
      const result = await saveScannedFood({
        id: initial.editingId ?? undefined,
        name: draft.name.trim(),
        brand: draft.brand.trim() || null,
        barcode: draft.barcode || null,
        basis: draft.basis,
        servingSize: draft.servingSize,
        servingUnit: draft.servingUnit,
        servingLabel: draft.servingLabel.trim() || null,
        servingsPerContainer: draft.servingsPerContainer,
        calories: draft.nutrients.calories,
        protein: draft.nutrients.protein,
        carbs: draft.nutrients.carbs,
        fat: draft.nutrients.fat,
        fiber: draft.nutrients.fiber,
        sugar: draft.nutrients.sugar,
        sodium: draft.nutrients.sodium,
        extraNutrients: Object.keys(extras).length > 0 ? extras : undefined,
        captureSource: initial.captureSource,
        labelScanId: initial.labelScanId,
        log: logIt ? { date, mealType, quantity, unit: effectiveLogUnit, idempotencyKey } : null,
      });
      if (!result.ok) {
        // The form stays open with every value intact.
        toast.error(result.error);
        return;
      }
      if (result.data.logged) {
        toast.success(`${draft.name} saved and logged to ${MEAL_TYPE_META[mealType].label.toLowerCase()}`);
      } else {
        toast.success(`${draft.name} saved to your foods`);
        if (result.data.logError) toast.error(`Not logged: ${result.data.logError}`);
      }
      router.refresh();
      onSaved();
    });
  }

  function moveToTrash() {
    if (!initial.editingId) return;
    startTransition(async () => {
      const result = await deleteFoodItem(initial.editingId as string);
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      toast.success(`${draft.name} moved to the Trash`, { description: "Restore it from Settings → Trash within 30 days." });
      router.refresh();
      onSaved();
    });
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="rounded-full border px-2 py-0.5">From: {CAPTURE_SOURCE_LABELS[initial.captureSource]}</span>
        {initial.editingId && <span className="rounded-full border px-2 py-0.5">Editing your saved food</span>}
      </div>

      {initial.note && <p className="rounded-lg border border-dashed px-3 py-2 text-sm">{initial.note}</p>}
      {generalFlags.length > 0 && (
        <ul className="space-y-1.5">
          {generalFlags.map((flag, index) => (
            <FlagLine key={index} flag={flag} />
          ))}
        </ul>
      )}

      <div className={cn("grid gap-4", initial.photoUrl && "md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]")}>
        {initial.photoUrl && (
          <figure className="space-y-1 md:sticky md:top-0 md:self-start">
            {/* eslint-disable-next-line @next/next/no-img-element -- a blob:/same-origin photo, not an optimisable asset */}
            <img
              src={initial.photoUrl}
              alt="The nutrition label photo the values were read from"
              className="max-h-56 w-full rounded-lg border object-contain md:max-h-[60vh]"
            />
            <figcaption className="text-xs text-muted-foreground">Compare each value against the photo.</figcaption>
          </figure>
        )}

        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <TextField
              id="review-name"
              label="Name"
              value={draft.name}
              flags={byField.get("name")}
              onChange={(value) => setField("name", value)}
            />
            <TextField
              id="review-brand"
              label="Brand (optional)"
              value={draft.brand}
              flags={byField.get("brand")}
              onChange={(value) => setField("brand", value)}
            />
            <TextField
              id="review-barcode"
              label="Barcode (optional)"
              inputMode="numeric"
              value={draft.barcode}
              flags={byField.get("barcode")}
              onChange={(value) => setField("barcode", value.replace(/\D/g, "").slice(0, 14))}
            />
            <div className="space-y-1.5">
              <Label>Values are</Label>
              <Select value={draft.basis} onValueChange={(value) => setField("basis", value as NutrientBasis)}>
                <SelectTrigger aria-label="Values are">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="per_serving">Per serving</SelectItem>
                  <SelectItem value="per_100g">Per 100 g</SelectItem>
                  <SelectItem value="per_package">Per package</SelectItem>
                  <SelectItem value="per_item">Per item</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          <fieldset className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <legend className="sr-only">Serving</legend>
            <NumberField
              label="Serving size"
              value={draft.servingSize}
              flags={byField.get("servingSize")}
              onChange={(value) => setField("servingSize", value)}
            />
            <div className="space-y-1.5">
              <Label>Unit</Label>
              <Select value={draft.servingUnit} onValueChange={(value) => setField("servingUnit", value)}>
                <SelectTrigger aria-label="Serving unit">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ALL_SERVING_UNITS.map((unit) => (
                    <SelectItem key={unit} value={unit}>
                      {unit}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="col-span-2">
              <TextField
                id="review-serving-label"
                label="As printed (optional)"
                value={draft.servingLabel}
                placeholder="2/3 cup (55 g)"
                onChange={(value) => setField("servingLabel", value)}
              />
            </div>
            <NumberField
              label="Servings / container"
              value={draft.servingsPerContainer}
              flags={byField.get("servingsPerContainer")}
              onChange={(value) => setField("servingsPerContainer", value)}
            />
          </fieldset>

          <fieldset className="space-y-2 rounded-lg border p-3">
            <legend className="px-1 text-sm font-medium">Nutrition facts</legend>
            <p className="text-xs text-muted-foreground">Leave a value empty if the label doesn&apos;t show it — empty is not zero.</p>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {PANEL_ROWS.map((row) => (
                <NumberField
                  key={row.key}
                  label={row.label}
                  value={valueOf(row.key)}
                  flags={byField.get(row.key as DraftField)}
                  onChange={(value) => setNutrient(row.key, value)}
                  className={row.indent ? "pl-2" : undefined}
                />
              ))}
            </div>
          </fieldset>

          <fieldset className="space-y-2 rounded-lg border p-3">
            <legend className="px-1 text-sm font-medium">Vitamins &amp; minerals</legend>
            {microKeys.length > 0 ? (
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                {microKeys.map((key) => (
                  <NumberField
                    key={key}
                    label={microLabel(key)}
                    value={draft.extras[key] ?? null}
                    flags={byField.get(key)}
                    onChange={(value) => setNutrient(key, value)}
                  />
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">None recorded.</p>
            )}
            {addableMicros.length > 0 && (
              <div className="flex gap-2">
                <Select value={addingMicro} onValueChange={(value) => setAddingMicro(value as ExtraNutrient)}>
                  <SelectTrigger className="h-9" aria-label="Add a nutrient">
                    <SelectValue placeholder="Add a nutrient…" />
                  </SelectTrigger>
                  <SelectContent>
                    {addableMicros.map((key) => (
                      <SelectItem key={key} value={key}>
                        {microLabel(key)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!addingMicro}
                  onClick={() => {
                    if (!addingMicro) return;
                    setNutrient(addingMicro, 0);
                    setAddingMicro("");
                  }}
                >
                  <Plus /> Add
                </Button>
              </div>
            )}
          </fieldset>

          <div className="space-y-3 rounded-lg border p-3">
            <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
              <Checkbox checked={logIt} onCheckedChange={(value) => setLogIt(value === true)} />
              Also log it now
            </label>
            {logIt && (
              <div className="grid grid-cols-3 gap-2">
                <div className="space-y-1.5">
                  <Label htmlFor="review-log-qty">Amount</Label>
                  <Input
                    id="review-log-qty"
                    type="number"
                    inputMode="decimal"
                    min={0.1}
                    step={0.1}
                    value={quantity}
                    onChange={(event) => setQuantity(Number(event.target.value) || 0)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label>Unit</Label>
                  <Select value={effectiveLogUnit} onValueChange={setLogUnit}>
                    <SelectTrigger aria-label="Log unit">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {servingOptions.map((option) => (
                        <SelectItem key={option.id} value={option.unit}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label>Meal</Label>
                  <Select value={mealType} onValueChange={(value) => setMealType(value as MealType)}>
                    <SelectTrigger aria-label="Meal">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {MEAL_TYPES.filter((type) => type !== "custom").map((type) => (
                        <SelectItem key={type} value={type}>
                          {MEAL_TYPE_META[type].label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="sticky bottom-[calc(-1rem-env(safe-area-inset-bottom,0px))] z-10 -mx-4 -mb-[calc(1rem+env(safe-area-inset-bottom,0px))] flex flex-wrap items-center justify-between gap-2 border-t bg-background px-4 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] pt-3 sm:-bottom-6 sm:-mx-6 sm:-mb-6 sm:px-6 sm:pb-6">
        <div className="flex gap-2">
          <Button type="button" variant="ghost" onClick={onBack} disabled={pending}>
            Back
          </Button>
          {initial.editingId && (
            <Button type="button" variant="ghost" onClick={moveToTrash} disabled={pending}>
              <Trash2 /> Move to Trash
            </Button>
          )}
        </div>
        <Button type="button" onClick={save} disabled={pending || blocking || (logIt && !(quantity > 0))}>
          {pending && <Loader2 className="animate-spin" />}
          {logIt ? "Save & log" : "Save food"}
        </Button>
        {blocking && (
          <p className="w-full text-right text-xs text-destructive" role="status">
            Fix the fields marked in red to save.
          </p>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

const FLAG_STYLE: Record<DraftFlag["level"], { ring: string; text: string; icon: typeof Info }> = {
  error: { ring: "border-destructive ring-1 ring-destructive", text: "text-destructive", icon: XCircle },
  warning: { ring: "border-amber-500 ring-1 ring-amber-500", text: "text-amber-700 dark:text-amber-400", icon: AlertTriangle },
  uncertain: { ring: "border-amber-400 border-dashed", text: "text-amber-700 dark:text-amber-400", icon: CircleHelp },
  info: { ring: "", text: "text-muted-foreground", icon: Info },
};

function FlagLine({ flag }: { flag: DraftFlag }) {
  const style = FLAG_STYLE[flag.level];
  const Icon = style.icon;
  return (
    <li className={cn("flex items-start gap-1.5 text-xs", style.text)}>
      <Icon className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
      <span>{flag.message}</span>
    </li>
  );
}

function FieldFlags({ id, flags }: { id: string; flags?: DraftFlag[] }) {
  if (!flags || flags.length === 0) return null;
  return (
    <ul id={id} className="space-y-1">
      {flags.map((flag, index) => (
        <FlagLine key={index} flag={flag} />
      ))}
    </ul>
  );
}

function TextField({
  id,
  label,
  value,
  onChange,
  flags,
  placeholder,
  inputMode,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  flags?: DraftFlag[];
  placeholder?: string;
  inputMode?: React.HTMLAttributes<HTMLInputElement>["inputMode"];
}) {
  const top = flags?.[0];
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        value={value}
        placeholder={placeholder}
        inputMode={inputMode}
        autoComplete="off"
        aria-invalid={top?.level === "error" || undefined}
        aria-describedby={top ? `${id}-flags` : undefined}
        className={cn(top && FLAG_STYLE[top.level].ring)}
        onChange={(event) => onChange(event.target.value)}
      />
      <FieldFlags id={`${id}-flags`} flags={flags} />
    </div>
  );
}

/** A number input where empty means null ("not on the label"), never 0. */
function NumberField({
  label,
  value,
  onChange,
  flags,
  className,
}: {
  label: string;
  value: number | null;
  onChange: (value: number | null) => void;
  flags?: DraftFlag[];
  className?: string;
}) {
  const id = React.useId();
  const [text, setText] = React.useState(value === null ? "" : String(value));
  // Follow outside changes (a new draft) without fighting the user's typing.
  const [seen, setSeen] = React.useState(value);
  if (value !== seen) {
    setSeen(value);
    if (Number(text) !== value || (value === null && text !== "")) setText(value === null ? "" : String(value));
  }
  const top = flags?.[0];
  return (
    <div className={cn("space-y-1.5", className)}>
      <Label htmlFor={id} className="text-xs">
        {label}
      </Label>
      <Input
        id={id}
        type="number"
        inputMode="decimal"
        step="any"
        value={text}
        aria-invalid={top?.level === "error" || undefined}
        aria-describedby={top ? `${id}-flags` : undefined}
        className={cn(top && FLAG_STYLE[top.level].ring)}
        onChange={(event) => {
          const raw = event.target.value;
          setText(raw);
          if (raw.trim() === "") onChange(null);
          else {
            const parsed = Number(raw);
            if (Number.isFinite(parsed)) onChange(parsed);
          }
        }}
      />
      <FieldFlags id={`${id}-flags`} flags={flags} />
    </div>
  );
}
