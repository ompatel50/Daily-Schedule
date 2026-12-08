"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { AlertTriangle, ClipboardPaste, Loader2, Save, Trash2, X } from "lucide-react";
import { toast } from "sonner";

import { FoodPicker } from "@/components/nutrition/food-picker";
import { toastMovedToTrash } from "@/components/shared/trash-toast";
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
import { Textarea } from "@/components/ui/textarea";
import type { FoodLike } from "@/lib/logic/nutrition";
import { computeRecipeNutrition } from "@/lib/logic/recipes";
import { availableUnits, UNIT_META, type AnyServingUnit } from "@/lib/logic/servings";
import { cn, formatNumber } from "@/lib/utils";
import type { FoodProviderId } from "@/lib/logic/food";
import {
  deleteRecipe,
  parsePastedIngredients,
  readIngredientsWithClaude,
  saveRecipe,
  type PastedIngredientMatch,
} from "@/server/actions/recipes";
import type { FoodResultView } from "@/server/actions/food-search";
import type { RecipeDetail } from "@/server/nutrition/plan-queries";

type EditorFood = FoodLike & { name: string };

interface Row {
  key: string;
  foodItemId: string | null;
  provider: FoodProviderId;
  externalId: string | null;
  name: string;
  quantity: string;
  unit: string;
  note: string | null;
  food: EditorFood;
}

let rowCounter = 0;
const nextKey = () => `row-${++rowCounter}`;

function unitsFor(food: EditorFood): AnyServingUnit[] {
  return availableUnits(food);
}

function defaultUnit(food: EditorFood): { unit: string; quantity: string } {
  const units = unitsFor(food);
  if (units.includes("g")) return { unit: "g", quantity: "100" };
  return { unit: units[0] ?? "serving", quantity: "1" };
}

/**
 * Build or edit a recipe. Totals are worked out live on this device with the
 * same maths the server uses on save; the server recomputes from the foods'
 * current values, so what is shown is what is stored. Saving an edit never
 * changes days already logged — those entries keep their snapshot.
 */
export function RecipeEditor({ recipe, today }: { recipe: RecipeDetail | null; today: string }) {
  const router = useRouter();
  const [name, setName] = React.useState(recipe?.name ?? "");
  const [servings, setServings] = React.useState(String(recipe?.servings ?? 4));
  const [cooked, setCooked] = React.useState(recipe?.cookedWeightG ? String(recipe.cookedWeightG) : "");
  const [notes, setNotes] = React.useState(recipe?.notes ?? "");
  const [rows, setRows] = React.useState<Row[]>(
    () =>
      recipe?.ingredients.map((ingredient) => ({
        key: nextKey(),
        foodItemId: ingredient.foodItemId,
        provider: "local",
        externalId: null,
        name: ingredient.name,
        quantity: String(ingredient.quantity),
        unit: ingredient.unit,
        note: ingredient.note,
        food: { ...ingredient.food, name: ingredient.name },
      })) ?? [],
  );
  const [pasteOpen, setPasteOpen] = React.useState(false);
  const [saving, startSaving] = React.useTransition();

  const servingsNumber = Number(servings);
  const cookedNumber = cooked.trim() ? Number(cooked) : null;
  const nutrition = React.useMemo(
    () =>
      computeRecipeNutrition(
        rows
          .filter((row) => Number(row.quantity) > 0)
          .map((row) => ({ food: row.food, quantity: Number(row.quantity), unit: row.unit })),
        servingsNumber > 0 ? servingsNumber : 1,
        cookedNumber && cookedNumber > 0 ? cookedNumber : null,
      ),
    [rows, servingsNumber, cookedNumber],
  );

  const addFood = (food: FoodResultView) => {
    const editorFood: EditorFood = { ...food, name: food.name };
    setRows((current) => [
      ...current,
      {
        key: nextKey(),
        foodItemId: food.id,
        provider: food.provider,
        externalId: food.externalId,
        name: food.name,
        note: null,
        food: editorFood,
        ...defaultUnit(editorFood),
      },
    ]);
  };

  const update = (key: string, patch: Partial<Row>) =>
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)));

  const valid =
    name.trim().length > 0 &&
    servingsNumber > 0 &&
    rows.length > 0 &&
    rows.every((row) => Number(row.quantity) > 0) &&
    (cookedNumber === null || cookedNumber > 0) &&
    nutrition.unconvertible.length === 0;

  const save = () =>
    startSaving(async () => {
      const result = await saveRecipe({
        id: recipe?.id,
        name,
        servings: servingsNumber,
        cookedWeightG: cookedNumber,
        notes: notes.trim() || null,
        ingredients: rows.map((row) => ({
          foodItemId: row.foodItemId ?? undefined,
          provider: row.foodItemId ? undefined : row.provider,
          externalId: row.foodItemId ? undefined : (row.externalId ?? undefined),
          quantity: Number(row.quantity),
          unit: row.unit,
          note: row.note,
        })),
      });
      if (!result.ok) return void toast.error(result.error);
      toast.success(recipe ? "Recipe updated — past logs are unchanged" : "Recipe saved — find it in food search");
      router.push("/nutrition/recipes");
      router.refresh();
    });

  const per = nutrition.perServing;

  return (
    <div className="space-y-5">
      <section className="space-y-3 rounded-xl border bg-card p-4">
        <div className="space-y-1.5">
          <Label htmlFor="recipe-name">Name</Label>
          <Input
            id="recipe-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Chicken curry"
            autoCapitalize="sentences"
            maxLength={120}
          />
        </div>
        <div className="flex gap-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            <Label htmlFor="recipe-servings">Servings</Label>
            <Input
              id="recipe-servings"
              type="number"
              min="0"
              step="any"
              value={servings}
              onChange={(event) => setServings(event.target.value)}
            />
          </div>
          <div className="min-w-0 flex-1 space-y-1.5">
            <Label htmlFor="recipe-cooked">Cooked weight (g)</Label>
            <Input
              id="recipe-cooked"
              type="number"
              min="0"
              step="any"
              value={cooked}
              onChange={(event) => setCooked(event.target.value)}
              placeholder="optional"
            />
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          Weigh the pot after cooking (minus the pot) and you can log this recipe by the gram.
        </p>
      </section>

      <section aria-labelledby="ingredients-title" className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 id="ingredients-title" className="text-base font-semibold">
            Ingredients
          </h3>
          <Button variant="outline" size="sm" onClick={() => setPasteOpen(true)}>
            <ClipboardPaste /> Paste a list
          </Button>
        </div>

        {rows.length === 0 && (
          <p className="rounded-lg border border-dashed px-4 py-4 text-center text-sm text-muted-foreground">
            Search, scan a barcode, or paste an ingredient list.
          </p>
        )}

        <ul className="space-y-2">
          {rows.map((row) => {
            const units = unitsFor(row.food);
            const bad = nutrition.unconvertible.includes(row.name) || !units.includes(row.unit as AnyServingUnit);
            return (
              <li key={row.key} className={cn("rounded-lg border p-3", bad && "border-amber-500/60")}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{row.name}</p>
                    {row.note && <p className="truncate text-xs text-muted-foreground">“{row.note}”</p>}
                  </div>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    className="touch-target shrink-0"
                    aria-label={`Remove ${row.name}`}
                    onClick={() => setRows((current) => current.filter((entry) => entry.key !== row.key))}
                  >
                    <X />
                  </Button>
                </div>
                <div className="mt-2 flex gap-2">
                  <Input
                    type="number"
                    min="0"
                    step="any"
                    value={row.quantity}
                    onChange={(event) => update(row.key, { quantity: event.target.value })}
                    aria-label={`Amount of ${row.name}`}
                    className="min-w-0 flex-1"
                  />
                  <Select value={row.unit} onValueChange={(unit) => update(row.key, { unit })}>
                    <SelectTrigger className="min-w-0 flex-1" aria-label={`Unit for ${row.name}`}>
                      <SelectValue placeholder="Unit" />
                    </SelectTrigger>
                    <SelectContent>
                      {units.map((unit) => (
                        <SelectItem key={unit} value={unit}>
                          {UNIT_META[unit].plural}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {bad && (
                  <p className="mt-1.5 flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400">
                    <AlertTriangle className="h-3.5 w-3.5" aria-hidden /> This food can&apos;t be measured in{" "}
                    {UNIT_META[row.unit as AnyServingUnit]?.plural ?? row.unit} — pick another unit.
                  </p>
                )}
              </li>
            );
          })}
        </ul>

        <FoodPicker date={today} onPick={addFood} placeholder="Add an ingredient…" excludeFoodId={recipe?.foodItemId} />
      </section>

      <section className="space-y-1.5">
        <Label htmlFor="recipe-notes">Notes</Label>
        <Textarea
          id="recipe-notes"
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
          rows={3}
          maxLength={4000}
          placeholder="Method, tips, where it's from…"
        />
      </section>

      <section
        aria-label="Nutrition per serving"
        className="sticky bottom-[calc(var(--bottom-chrome,0px)+0.5rem)] z-10 rounded-xl border bg-background/95 p-3 shadow-sm backdrop-blur"
      >
        <div className="flex items-center justify-between gap-2">
          <p className="tabular min-w-0 flex-1 leading-tight" aria-live="polite">
            <span className="block text-sm font-semibold">{formatNumber(per.calories)} kcal / serving</span>
            <span className="block truncate text-xs text-muted-foreground">
              P {formatNumber(per.protein, 1)} · C {formatNumber(per.carbs, 1)} · F {formatNumber(per.fat, 1)}
              {nutrition.servingGrams ? ` · ${formatNumber(nutrition.servingGrams)} g` : ""}
            </span>
          </p>
          <div className="flex shrink-0 gap-1">
            {recipe && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Delete recipe"
                disabled={saving}
                onClick={() =>
                  startSaving(async () => {
                    const result = await deleteRecipe(recipe.id);
                    if (!result.ok) return void toast.error(result.error);
                    toastMovedToTrash("Recipe moved to Trash", "Recipe", recipe.id, () => router.refresh());
                    router.push("/nutrition/recipes");
                    router.refresh();
                  })
                }
              >
                <Trash2 />
              </Button>
            )}
            <Button onClick={save} disabled={!valid || saving} aria-label="Save recipe">
              {saving ? <Loader2 className="animate-spin" /> : <Save />} Save
            </Button>
          </div>
        </div>
      </section>

      {pasteOpen && (
        <PasteDialog
          onClose={() => setPasteOpen(false)}
          onAdd={(added) => {
            setRows((current) => [...current, ...added]);
            setPasteOpen(false);
          }}
        />
      )}
    </div>
  );
}

/**
 * Paste → parse (deterministic, on the server) → review every line → add.
 * Nothing is added until the user confirms; unmatched lines are skipped
 * unless a food is picked for them.
 */
function PasteDialog({ onClose, onAdd }: { onClose: () => void; onAdd: (rows: Row[]) => void }) {
  const [text, setText] = React.useState("");
  const [lines, setLines] = React.useState<PastedIngredientMatch[] | null>(null);
  const [choice, setChoice] = React.useState<Record<number, string>>({});
  const [pending, startTransition] = React.useTransition();
  const [asking, startAsking] = React.useTransition();
  const [askedClaude, setAskedClaude] = React.useState(false);

  const unmatchedIndexes = lines ? lines.flatMap((line, index) => (line.candidates.length === 0 ? [index] : [])) : [];

  // Opt-in only, and only the unmatched lines' text: the deterministic
  // parser has already had its go at every line.
  const askClaude = () =>
    startAsking(async () => {
      if (!lines || unmatchedIndexes.length === 0) return;
      const result = await readIngredientsWithClaude({ lines: unmatchedIndexes.map((index) => lines[index].raw) });
      setAskedClaude(true);
      if (!result.ok) return void toast.error(result.error);
      const next = [...lines];
      const picks: Record<number, string> = {};
      result.data.lines.forEach((line, offset) => {
        const index = unmatchedIndexes[offset];
        next[index] = line;
        picks[index] = line.candidates[0]?.id ?? "";
      });
      const found = result.data.lines.filter((line) => line.candidates.length > 0).length;
      setLines(next);
      setChoice((current) => ({ ...current, ...picks }));
      if (found === 0) toast.info("Claude couldn't find matches either — add those with search after.");
      else toast.success(`Matched ${found} more line${found === 1 ? "" : "s"} — check them before adding.`);
    });

  const parse = () =>
    startTransition(async () => {
      const result = await parsePastedIngredients({ text });
      if (!result.ok) return void toast.error(result.error);
      setLines(result.data.lines);
      setAskedClaude(false);
      setChoice(
        Object.fromEntries(result.data.lines.map((line, index) => [index, line.candidates[0]?.id ?? ""])),
      );
    });

  const confirm = () => {
    if (!lines) return;
    const rows: Row[] = [];
    lines.forEach((line, index) => {
      const candidate = line.candidates.find((entry) => entry.id === choice[index]);
      if (!candidate) return;
      const food: EditorFood = { ...candidate.food, name: candidate.name };
      const units = unitsFor(food);
      let parsedUnit = line.unit && units.includes(line.unit as AnyServingUnit) ? line.unit : null;
      // A bare count ("2 onions" reads as pieces) of a food with no piece
      // size is that many servings — keep the number rather than drop it.
      const countLike = line.unit === null || line.unit === "piece" || line.unit === "serving";
      if (!parsedUnit && countLike) {
        parsedUnit = units.includes("piece") ? "piece" : units.includes("serving") ? "serving" : null;
      }
      const fallback = defaultUnit(food);
      rows.push({
        key: nextKey(),
        foodItemId: candidate.id,
        provider: "local",
        externalId: null,
        name: candidate.name,
        unit: parsedUnit ?? fallback.unit,
        // A unit this food can't take (cups of something with no density)
        // falls back to the food's default amount, flagged for review.
        quantity: parsedUnit ? String(line.quantity) : fallback.quantity,
        note: line.raw.slice(0, 200),
        food,
      });
    });
    onAdd(rows);
  };

  const matched = lines ? lines.filter((_, index) => choice[index]).length : 0;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Paste ingredients</DialogTitle>
          <DialogDescription>
            One per line, like “200 g rice” or “1½ cups milk”. You&apos;ll check every match before anything is added.
          </DialogDescription>
        </DialogHeader>

        {lines === null ? (
          <Textarea
            value={text}
            onChange={(event) => setText(event.target.value)}
            rows={8}
            maxLength={6000}
            placeholder={"2 chicken breasts\n200 g basmati rice\n1 tbsp olive oil\n1 onion"}
            aria-label="Ingredient list"
          />
        ) : (
          <ul className="space-y-2">
            {lines.map((line, index) => (
              <li key={index} className="rounded-lg border p-3">
                <p className="text-xs text-muted-foreground">“{line.raw}”</p>
                <p className="mt-0.5 text-sm">
                  <span className="tabular font-medium">
                    {line.status === "parsed" ? `${formatNumber(line.quantity, 2)} ${line.unit ?? "×"}` : "amount?"}
                  </span>{" "}
                  {line.name}
                </p>
                {line.candidates.length > 0 ? (
                  <Select value={choice[index] || "skip"} onValueChange={(value) => setChoice((current) => ({ ...current, [index]: value === "skip" ? "" : value }))}>
                    <SelectTrigger className="mt-2" aria-label={`Food for ${line.name}`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {line.candidates.map((candidate) => (
                        <SelectItem key={candidate.id} value={candidate.id}>
                          {candidate.name}
                          {candidate.brand ? ` · ${candidate.brand}` : ""}
                        </SelectItem>
                      ))}
                      <SelectItem value="skip">Skip this line</SelectItem>
                    </SelectContent>
                  </Select>
                ) : (
                  <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">
                    No match — skipped. Add it with search after.
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}

        {lines !== null && unmatchedIndexes.length > 0 && !askedClaude && (
          <div className="space-y-2 rounded-lg border border-dashed p-3 text-sm">
            <p>
              {unmatchedIndexes.length} line{unmatchedIndexes.length === 1 ? "" : "s"} didn&apos;t match. Claude can
              tidy {unmatchedIndexes.length === 1 ? "it" : "them"} into searchable names — you still check every match.
            </p>
            <p className="text-xs text-muted-foreground">
              Optional. Only the text of those lines is sent to Anthropic; nothing else from your account.
            </p>
            <Button type="button" variant="outline" onClick={askClaude} disabled={asking}>
              {asking && <Loader2 className="animate-spin" />} Ask Claude
            </Button>
          </div>
        )}

        <DialogFooter>
          {lines === null ? (
            <Button onClick={parse} disabled={pending || !text.trim()}>
              {pending && <Loader2 className="animate-spin" />} Read list
            </Button>
          ) : (
            <Button onClick={confirm} disabled={matched === 0}>
              Add {matched} ingredient{matched === 1 ? "" : "s"}
            </Button>
          )}
          <Button variant="outline" onClick={lines === null ? onClose : () => { setLines(null); setAskedClaude(false); }}>
            {lines === null ? "Cancel" : "Back"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
