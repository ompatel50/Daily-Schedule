import { z } from "zod";
import { MAX_DAY_RESET_MINUTE } from "@/lib/logic/operational-day";
import {
  ACCOUNT_TYPES,
  BILL_KINDS,
  BILL_RECURRENCES,
  BUDGETABLE_CATEGORIES,
  BUDGET_ALERT_THRESHOLDS,
  BUDGET_PERIODS,
  DOCUMENT_KINDS,
  FINANCE_CATEGORIES,
  isBookkeepingCategory,
  FOOD_CATEGORIES,
  GOAL_DOMAINS,
  HABIT_CATEGORIES,
  HABIT_STATUSES,
  HEALTH_METRIC_TYPES,
  INTENSITIES,
  ITEM_STATUSES,
  MEAL_TYPES,
  PRIORITIES,
  REPEAT_UNITS,
  SCHEDULE_CATEGORIES,
  SERVING_UNITS,
  WORKOUT_TYPES,
} from "./enums";
import { ASSISTANT_LIMITS, ASSISTANT_MODES } from "./logic/assistant";
import { EXTRA_NUTRIENTS, FOOD_PROVIDERS } from "./logic/food";
import { CAPTURE_SOURCES } from "./logic/label-scan";
import { parseRule } from "./logic/recurrence";
import { GOAL_COMPARISONS, GOAL_DAY_TYPES, GOAL_SOURCES } from "./logic/goals";
import { TEMPLATE_APPLY_MODES } from "./logic/planner";
import { DAYPARTS, OVERRIDE_KINDS, SCHEDULE_MODES } from "./logic/schedule";
import { NUTRIENT_BASES } from "./logic/servings";
import { normalizeTagNames, TAG_NAME_MAX, TASK_TAG_LIMIT } from "./logic/tasks";

/** Every server action validates its input through one of these schemas. */

export const dayKey = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Expected a YYYY-MM-DD date");

const minute = z.number().int().min(0).max(1439);
const optionalMinute = minute.nullable().optional();

export const scheduleItemSchema = z
  .object({
    id: z.string().optional(),
    title: z.string().trim().min(1, "Title is required").max(200),
    notes: z.string().max(5000).nullable().optional(),
    date: dayKey,
    startMinute: optionalMinute,
    endMinute: optionalMinute,
    allDay: z.boolean().default(false),
    category: z.enum(SCHEDULE_CATEGORIES).default("personal"),
    priority: z.enum(PRIORITIES).default("medium"),
    status: z.enum(ITEM_STATUSES).default("planned"),
    recurrenceRule: z.string().nullable().optional(),
    tagIds: z.array(z.string()).default([]),
    habitId: z.string().nullable().optional(),
  })
  // There is deliberately NO "end must be after start" rule: an end clock
  // earlier than the start is a valid cross-midnight block (11:45 PM →
  // 12:15 AM ends on the next calendar day), and an end equal to the start is
  // a zero-duration point item. See src/lib/logic/schedule-span.ts.
  // A submitted repeat must be one the engine actually understands — silently
  // dropping malformed recurrence would save an item the user believes
  // repeats. The item's own date is the series' start date; the rule's
  // inclusive `until` (the optional end date) may not precede it.
  .superRefine((value, ctx) => {
    if (value.recurrenceRule === null || value.recurrenceRule === undefined) return;
    const rule = parseRule(value.recurrenceRule);
    if (!rule) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["recurrenceRule"],
        message: "The repeat settings could not be read",
      });
      return;
    }
    if (rule.until !== undefined) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(rule.until)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["recurrenceRule"],
          message: "The end date is not a valid date",
        });
      } else if (rule.until < value.date) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["recurrenceRule"],
          message: "The end date cannot be before the start date",
        });
      }
    }
  });

export type ScheduleItemInput = z.infer<typeof scheduleItemSchema>;

export const quickAddSchema = z.object({
  text: z.string().trim().min(1).max(300),
  date: dayKey,
});

export const scheduleTemplateSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(1000).nullable().optional(),
  category: z.enum(SCHEDULE_CATEGORIES).default("personal"),
  items: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(200),
        startMinute: optionalMinute,
        endMinute: optionalMinute,
        allDay: z.boolean().default(false),
        category: z.enum(SCHEDULE_CATEGORIES).default("personal"),
        priority: z.enum(PRIORITIES).default("medium"),
        notes: z.string().max(2000).nullable().optional(),
      }),
    )
    .min(1, "Add at least one item"),
});

/** Applying a saved routine to a day. `mode` answers "it's already there". */
export const templateApplySchema = z.object({
  templateId: z.string().min(1),
  date: dayKey,
  mode: z.enum(TEMPLATE_APPLY_MODES).default("auto"),
});

/**
 * Copying one operational day's (or week's) planner layout onto another.
 * `confirm` repeats a call whose first run reported conflicts.
 */
export const plannerCopySchema = z
  .object({
    from: dayKey,
    to: dayKey,
    confirm: z.boolean().default(false),
  })
  .refine((value) => value.from !== value.to, {
    message: "Pick a different day to copy to",
    path: ["to"],
  });

export type PlannerCopyInput = z.infer<typeof plannerCopySchema>;

/**
 * How far an edit or a delete reaches on a recurring item: just this
 * occurrence, everything before it, this one and everything after it, or the
 * whole series. `previous` is delete-only — it trims the series from the
 * start, the mirror image of `future` trimming it from the end, and an edit
 * has no backward-only meaning.
 */
export const seriesScopeSchema = z.enum(["one", "previous", "future", "all"]);
export type SeriesScope = z.infer<typeof seriesScopeSchema>;

/** The edit dialog's live "would this double-book?" check. Read-only. */
export const conflictPreviewSchema = z.object({
  date: dayKey,
  startMinute: minute.nullable(),
  endMinute: minute.nullable(),
  allDay: z.boolean(),
  excludeId: z.string().optional(),
});

export const habitSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1, "Name is required").max(120),
  description: z.string().max(1000).nullable().optional(),
  category: z.enum(HABIT_CATEGORIES).default("health"),
  targetValue: z.number().positive().nullable().optional(),
  unit: z.string().max(20).nullable().optional(),
  color: z.string().max(20).default("emerald"),
  icon: z.string().max(40).default("Check"),
  startDate: dayKey,
  endDate: dayKey.nullable().optional(),
  // The pause window — either bound may be open; both set must be in order.
  pausedFrom: dayKey.nullable().optional(),
  pausedUntil: dayKey.nullable().optional(),
  archived: z.boolean().default(false),
});

export const goalMilestoneSchema = z.object({
  id: z.string().optional(),
  goalId: z.string().min(1),
  label: z.string().trim().max(120).nullable().optional(),
  targetValue: z.number().finite("Must be a number"),
  targetDate: dayKey.nullable().optional(),
  reminderEnabled: z.boolean().default(false),
});

export const habitLogSchema = z.object({
  habitId: z.string().min(1),
  date: dayKey,
  status: z.enum(HABIT_STATUSES),
  value: z.number().nullable().optional(),
  notes: z.string().max(1000).nullable().optional(),
});

/** A finite, non-negative number — `.finite()` rejects NaN and Infinity. */
const nutrientAmount = (max: number) =>
  z.number().finite("Must be a number").min(0, "Cannot be negative").max(max);

export const foodItemSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1, "Name is required").max(160),
  brand: z.string().max(120).nullable().optional(),
  description: z.string().max(400).nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
  basis: z.enum(NUTRIENT_BASES).default("per_100g"),
  servingSize: z.number().positive("Serving size must be greater than 0").max(100000).default(100),
  servingUnit: z.string().max(20).default("g"),
  servingLabel: z.string().max(80).nullable().optional(),
  calories: nutrientAmount(10000),
  protein: nutrientAmount(1000).default(0),
  carbs: nutrientAmount(1000).default(0),
  fat: nutrientAmount(1000).default(0),
  fiber: nutrientAmount(1000).default(0),
  sugar: nutrientAmount(1000).default(0),
  sodium: nutrientAmount(500000).default(0),
  /** Optional micronutrients, keyed by the names in `lib/logic/food`. */
  extraNutrients: z.record(z.string(), nutrientAmount(1_000_000)).optional(),
  category: z.enum(FOOD_CATEGORIES).default("other"),
  favorite: z.boolean().optional(),
  /** Retail EAN/UPC digits, so a scan of this product resolves locally. */
  barcode: z
    .string()
    .regex(/^\d{8,14}$/, "A barcode is 8–14 digits")
    .nullable()
    .optional(),
});

/**
 * Quick Add Food's review-screen Save. Same fields as a custom food, except:
 * core nutrients may be null ("not on the label" is not zero — it lowers the
 * food's completeness instead), extras are limited to the nutrients the app
 * tracks, and it carries its provenance (capture source, the label scan it
 * came from) plus an optional "log it to a meal now" in the same step.
 */
const nullableNutrient = (max: number) => nutrientAmount(max).nullable();

export const scannedFoodSchema = z.object({
  /** Set when re-editing one of the user's own custom foods (a re-scan). */
  id: z.string().min(1).max(40).optional(),
  name: z.string().trim().min(1, "Name is required").max(160),
  brand: z.string().trim().max(120).nullable().optional(),
  barcode: z
    .string()
    .regex(/^\d{8,14}$/, "A barcode is 8–14 digits")
    .nullable()
    .optional(),
  basis: z.enum(NUTRIENT_BASES),
  servingSize: z.number().positive("Serving size must be greater than 0").max(100000),
  servingUnit: z.string().trim().min(1).max(20),
  servingLabel: z.string().trim().max(80).nullable().optional(),
  servingsPerContainer: z.number().positive().max(1000).nullable().optional(),
  calories: nutrientAmount(10000),
  protein: nullableNutrient(1000),
  carbs: nullableNutrient(1000),
  fat: nullableNutrient(1000),
  fiber: nullableNutrient(1000),
  sugar: nullableNutrient(1000),
  sodium: nullableNutrient(500000),
  extraNutrients: z.record(z.enum(EXTRA_NUTRIENTS), nutrientAmount(1_000_000)).optional(),
  category: z.enum(FOOD_CATEGORIES).default("other"),
  captureSource: z.enum(CAPTURE_SOURCES),
  labelScanId: z.string().min(1).max(40).nullable().optional(),
  log: z
    .object({
      date: dayKey,
      mealType: z.enum(MEAL_TYPES),
      quantity: z.number().positive("Quantity must be greater than 0").max(10000),
      unit: z.enum(SERVING_UNITS),
      idempotencyKey: z.string().min(8).max(80),
    })
    .nullable()
    .optional(),
});
export type ScannedFoodInput = z.input<typeof scannedFoodSchema>;

/**
 * `idempotencyKey` is generated per save attempt by the client. A double-click,
 * a retried submit and an optimistic replay all carry the same one, and the
 * unique index on `(mealId, idempotencyKey)` turns the second write into a
 * no-op. Deliberate duplication uses a fresh key, so it still works.
 */
export const mealEntrySchema = z.object({
  date: dayKey,
  mealType: z.enum(MEAL_TYPES),
  mealLabel: z.string().max(60).nullable().optional(),
  /** Internal id, when the food is already in the database. */
  foodItemId: z.string().min(1).optional(),
  /** Provider identity, when logging a result that has not been cached yet. */
  provider: z.enum(FOOD_PROVIDERS).optional(),
  externalId: z.string().min(1).max(64).optional(),
  quantity: z.number().positive("Quantity must be greater than 0").max(10000),
  unit: z.enum(SERVING_UNITS).default("serving"),
  idempotencyKey: z.string().min(8).max(80).optional(),
});

// --- recipes, meal plan, grocery (src/lib/logic/recipes.ts, grocery.ts) -------

const recipeIngredientSchema = z
  .object({
    foodItemId: z.string().min(1).optional(),
    provider: z.enum(FOOD_PROVIDERS).optional(),
    externalId: z.string().min(1).max(64).optional(),
    quantity: z.number().positive("Each ingredient needs an amount").max(100000),
    unit: z.enum(SERVING_UNITS),
    note: z.string().max(200).nullable().optional(),
  })
  .refine((row) => Boolean(row.foodItemId || row.externalId), { message: "Pick a food for every ingredient" });

export const recipeSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().trim().min(1, "Give the recipe a name").max(120),
  servings: z.number().positive("Servings must be more than 0").max(500),
  cookedWeightG: z.number().positive().max(100000).nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
  ingredients: z.array(recipeIngredientSchema).min(1, "Add at least one ingredient").max(80, "Up to 80 ingredients"),
});

export const pastedIngredientsSchema = z.object({
  text: z.string().trim().min(1, "Paste an ingredient list").max(6000, "That list is too long — paste up to 6000 characters"),
});

// --- plate photos + ingredient fallback (src/lib/logic/plate.ts) -----------

export const plateLogSchema = z.object({
  scanId: z.string().min(1).max(40),
  date: dayKey,
  mealType: z.enum(MEAL_TYPES),
  items: z
    .array(
      z
        .object({
          /** The row's original position — keeps its idempotency key stable when rows are removed. */
          row: z.number().int().min(0).max(99),
          foodItemId: z.string().min(1).optional(),
          provider: z.enum(FOOD_PROVIDERS).optional(),
          externalId: z.string().min(1).max(64).optional(),
          quantity: z.number().positive("Each item needs an amount").max(10000),
          unit: z.enum(SERVING_UNITS),
        })
        .refine((row) => Boolean(row.foodItemId || row.externalId), { message: "Pick a food for every item" }),
    )
    .min(1, "Keep at least one item to log")
    .max(30, "That's more items than one meal holds"),
});

export const ingredientFallbackSchema = z.object({
  lines: z.array(z.string().trim().min(1).max(200)).min(1).max(40, "Ask about up to 40 lines at a time"),
});

export const plannedMealSchema = z.object({
  date: dayKey,
  mealType: z.enum(MEAL_TYPES),
  foodItemId: z.string().min(1).optional(),
  /** A provider result not cached yet — materialized on save, like logFood. */
  provider: z.enum(FOOD_PROVIDERS).optional(),
  externalId: z.string().min(1).max(64).optional(),
  quantity: z.number().positive().max(10000),
  unit: z.enum(SERVING_UNITS),
  note: z.string().max(200).nullable().optional(),
});

export const planTemplateSchema = z.object({
  templateId: z.string().min(1),
  date: dayKey,
  mealType: z.enum(MEAL_TYPES).optional(),
});

export const groceryGenerateSchema = z
  .object({
    fromDate: dayKey,
    toDate: dayKey,
    name: z.string().trim().max(80).optional(),
  })
  .refine((range) => range.fromDate <= range.toDate, { message: "The end date is before the start", path: ["toDate"] })
  .refine(
    (range) => (Date.parse(range.toDate) - Date.parse(range.fromDate)) / 86_400_000 <= 31,
    { message: "Plan up to 31 days at a time", path: ["toDate"] },
  );

export const manualGroceryItemSchema = z.object({
  listId: z.string().min(1),
  name: z.string().trim().min(1, "Name the item").max(120),
  quantityLabel: z.string().trim().max(40).optional(),
  category: z.string().max(30).optional(),
});

export const groceryOpsSchema = z
  .array(
    z.object({
      listId: z.string().min(1).max(64),
      itemId: z.string().min(1).max(64),
      field: z.enum(["checked", "haveIt"]),
      value: z.boolean(),
      at: z.union([z.number().finite(), z.string().max(40)]),
    }),
  )
  .max(500);

/** "Same as yesterday": copy one meal slot from a past day onto a day. */
export const copyMealSchema = z.object({
  fromDate: dayKey,
  toDate: dayKey,
  mealType: z.enum(MEAL_TYPES),
});

export const updateMealEntrySchema = z.object({
  id: z.string().min(1),
  quantity: z.number().positive().max(10000),
  unit: z.enum(SERVING_UNITS),
});

export const moveMealEntrySchema = z.object({
  id: z.string().min(1),
  date: dayKey.optional(),
  mealType: z.enum(MEAL_TYPES).optional(),
  mealLabel: z.string().max(60).nullable().optional(),
});

// --- workout sessions -------------------------------------------------------

/**
 * A session starts from a template, from a past workout, or empty. All three
 * are optional and mutually exclusive in practice; the action picks whichever
 * is present, preferring the template.
 */
export const startSessionSchema = z.object({
  date: dayKey,
  templateId: z.string().min(1).optional(),
  fromWorkoutId: z.string().min(1).optional(),
  name: z.string().trim().max(120).optional(),
  type: z.enum(WORKOUT_TYPES).optional(),
});

/**
 * Ticking a set. Everything is optional because the common case is tapping the
 * checkbox and accepting the target — the action falls back to it rather than
 * writing nulls over a plan.
 */
export const completeSetSchema = z.object({
  id: z.string().min(1),
  reps: z.number().int().min(0).max(1000).nullable().optional(),
  weightKg: z.number().min(0).max(2000).nullable().optional(),
  rpe: z.number().min(0).max(10).nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
});

export const addSessionSetSchema = z.object({
  workoutId: z.string().min(1),
  exercise: z.string().trim().min(1, "Exercise is required").max(120),
  targetReps: z.number().int().min(0).max(1000).nullable().optional(),
  targetWeightKg: z.number().min(0).max(2000).nullable().optional(),
});

/**
 * Rest override for one exercise's sets within the open session. Null (or 0)
 * clears it back to the session default.
 */
export const setExerciseRestSchema = z.object({
  workoutId: z.string().min(1),
  exercise: z.string().trim().min(1, "Exercise is required").max(120),
  restSec: z.number().int().min(0).max(3600).nullable(),
});

/** Superset key for one exercise's sets; null takes it out of its group. */
export const setExerciseGroupSchema = z.object({
  workoutId: z.string().min(1),
  exercise: z.string().trim().min(1, "Exercise is required").max(120),
  group: z
    .string()
    .trim()
    .regex(/^[A-Z]$/, "One letter, A–Z")
    .nullable(),
});

/**
 * Writing a progression estimate onto an exercise's outstanding targets. Only
 * ever sent from an explicit "apply" tap — suggestions never apply themselves.
 */
export const applyProgressionSchema = z.object({
  workoutId: z.string().min(1),
  exercise: z.string().trim().min(1, "Exercise is required").max(120),
  targetWeightKg: z.number().min(0).max(2000),
});

export const workoutSetSchema = z.object({
  id: z.string().optional(),
  exercise: z.string().trim().min(1).max(120),
  setNumber: z.number().int().min(1).default(1),
  reps: z.number().int().min(0).max(1000).nullable().optional(),
  weightKg: z.number().min(0).max(2000).nullable().optional(),
  durationSec: z.number().int().min(0).max(86400).nullable().optional(),
  distanceM: z.number().min(0).max(1000000).nullable().optional(),
  restSec: z.number().int().min(0).max(3600).nullable().optional(),
  rpe: z.number().min(0).max(10).nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
  completed: z.boolean().default(true),
});

export const workoutSchema = z.object({
  id: z.string().optional(),
  date: dayKey,
  time: z
    .string()
    .regex(/^\d{2}:\d{2}$/)
    .nullable()
    .optional(),
  name: z.string().trim().min(1, "Name is required").max(160),
  type: z.enum(WORKOUT_TYPES).default("strength"),
  durationMin: z.number().int().min(0).max(1440).default(0),
  intensity: z.enum(INTENSITIES).default("moderate"),
  caloriesBurned: z.number().int().min(0).max(20000).nullable().optional(),
  avgHeartRate: z.number().int().min(0).max(250).nullable().optional(),
  distanceKm: z.number().min(0).max(1000).nullable().optional(),
  perceivedEffort: z.number().int().min(1).max(10).nullable().optional(),
  notes: z.string().max(5000).nullable().optional(),
  status: z.enum(["planned", "completed", "skipped"]).default("completed"),
  sets: z.array(workoutSetSchema).default([]),
  addToPlanner: z.boolean().default(true),
});

export const workoutTemplateSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1).max(120),
  type: z.enum(WORKOUT_TYPES).default("strength"),
  description: z.string().max(1000).nullable().optional(),
  durationMin: z.number().int().min(0).max(1440).default(45),
  intensity: z.enum(INTENSITIES).default("moderate"),
  exercises: z
    .array(
      z.object({
        exercise: z.string().trim().min(1).max(120),
        sets: z.number().int().min(1).max(30).default(3),
        reps: z.number().int().min(0).max(1000).optional(),
        weightKg: z.number().min(0).max(2000).optional(),
        restSec: z.number().int().min(0).max(3600).optional(),
        notes: z.string().max(300).optional(),
        /** Superset/circuit key ("A", "B"…). Absent means ungrouped. */
        group: z.string().trim().max(10).optional(),
      }),
    )
    .default([]),
});

/** One water / caffeine quick tap (src/lib/logic/quick-tap.ts). */
export const quickTapSchema = z
  .object({
    date: dayKey,
    kind: z.enum(["water", "caffeine"]),
    amount: z.number().int().min(1),
    idempotencyKey: z.string().min(8).max(80),
  })
  .refine((tap) => tap.amount <= (tap.kind === "water" ? 3000 : 1000), {
    message: "That amount is too large for one tap",
    path: ["amount"],
  });

const quickTapPresetSchema = z.object({
  label: z.string().trim().min(1, "Give the preset a name").max(24),
  amount: z.number().int().min(1),
});

export const quickTapPresetsSchema = z.object({
  water: z
    .array(quickTapPresetSchema.refine((preset) => preset.amount <= 3000, { message: "Up to 3000 ml", path: ["amount"] }))
    .min(1, "Keep at least one water button")
    .max(6),
  caffeine: z
    .array(quickTapPresetSchema.refine((preset) => preset.amount <= 1000, { message: "Up to 1000 mg", path: ["amount"] }))
    .min(1, "Keep at least one caffeine button")
    .max(6),
  lateCaffeineMinute: z.number().int().min(0).max(1439),
});

export const healthMetricSchema = z.object({
  date: dayKey,
  type: z.enum(HEALTH_METRIC_TYPES),
  value: z.number().min(0).max(1000000),
  secondaryValue: z.number().min(0).max(1000).nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
  /** Optional time of the reading, HH:mm. */
  time: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .nullable()
    .optional(),
});

/** The schedule half of a goal or habit form. Shared so both stay in step. */
export const scheduleInputSchema = z
  .object({
    mode: z.enum(SCHEDULE_MODES).default("every_day"),
    weekdays: z.array(z.number().int().min(0).max(6)).default([]),
    interval: z.number().int().min(1).max(365).default(1),
    timesPerWeek: z.number().int().min(1).max(7).nullable().default(null),
    monthDay: z.number().int().min(1).max(31).nullable().default(null),
    enabled: z.boolean().default(true),
    daypart: z.enum(DAYPARTS).default("anytime"),
    timeMinute: optionalMinute,
    reminderEnabled: z.boolean().default(false),
    reminderMinute: optionalMinute,
  })
  .refine((value) => value.mode !== "weekdays" || value.weekdays.length > 0, {
    message: "Pick at least one day",
    path: ["weekdays"],
  })
  .refine((value) => value.mode !== "times_per_week" || (value.timesPerWeek ?? 0) > 0, {
    message: "Choose how many times per week",
    path: ["timesPerWeek"],
  });

export type ScheduleFormInput = z.infer<typeof scheduleInputSchema>;

/** How a schedule change should treat already-scored history. */
export const scheduleApplySchema = z.object({
  mode: z.enum(["forward", "from", "all"]).default("forward"),
  from: dayKey.optional(),
});

export const goalSchema = z.object({
  id: z.string().optional(),
  domain: z.enum(GOAL_DOMAINS),
  metric: z.string().min(1).max(60),
  label: z.string().trim().min(1, "Name is required").max(120),
  description: z.string().max(1000).nullable().optional(),
  target: z.number().min(0).max(1000000),
  targetMax: z.number().min(0).max(1000000).nullable().optional(),
  unit: z.string().max(20).default(""),
  direction: z.enum(GOAL_COMPARISONS).default("gte"),
  period: z.enum(["daily", "weekly", "monthly"]).default("daily"),
  source: z.enum(GOAL_SOURCES).default("manual"),
  sourceRef: z.string().max(60).nullable().optional(),
  /** all | training | rest — which kind of day the goal applies to. */
  dayType: z.enum(GOAL_DAY_TYPES).default("all"),
  startDate: dayKey.nullable().optional(),
  endDate: dayKey.nullable().optional(),
  active: z.boolean().default(true),
});

/** Goal creation/editing including its schedule — one atomic submission. */
export const goalWithScheduleSchema = z.object({
  goal: goalSchema,
  schedule: scheduleInputSchema,
  apply: scheduleApplySchema.optional(),
});

/** Habit creation/editing including its schedule — one atomic submission. */
export const habitWithScheduleSchema = z.object({
  habit: habitSchema,
  schedule: scheduleInputSchema,
  apply: scheduleApplySchema.optional(),
});

export const goalEntrySchema = z.object({
  goalId: z.string().min(1),
  date: dayKey,
  status: z.enum(["done", "skipped", "excused"]),
  value: z.number().nullable().optional(),
  notes: z.string().max(1000).nullable().optional(),
});

export const dateOverrideSchema = z.object({
  ownerType: z.enum(["goal", "habit"]),
  ownerId: z.string().min(1),
  date: dayKey,
  kind: z.enum(OVERRIDE_KINDS),
  movedToDate: dayKey.nullable().optional(),
  timeMinute: optionalMinute,
  note: z.string().max(500).nullable().optional(),
});

export const journalSchema = z.object({
  date: dayKey,
  title: z.string().max(200).nullable().optional(),
  content: z.string().max(50000).default(""),
  mood: z.number().int().min(1).max(5).nullable().optional(),
  energy: z.number().int().min(1).max(5).nullable().optional(),
});

export const reminderSchema = z.object({
  id: z.string().optional(),
  title: z.string().trim().min(1).max(160),
  message: z.string().max(500).nullable().optional(),
  remindAt: z.string().min(1),
  repeat: z.enum(["none", "daily", "weekdays", "weekly"]).default("none"),
  enabled: z.boolean().default(true),
});

export const settingsSchema = z.object({
  name: z.string().trim().min(1).max(80),
  timezone: z.string().max(60),
  birthDate: z.string().nullable().optional(),
  heightCm: z.number().min(0).max(300).nullable().optional(),
  sex: z.enum(["male", "female", "other"]).nullable().optional(),
  activityLevel: z.enum(["sedentary", "light", "moderate", "active", "athlete"]),
  weekStartsOn: z.number().int().min(0).max(1),
  unitSystem: z.enum(["imperial", "metric"]),
  dayStartHour: z.number().int().min(0).max(23),
  dayEndHour: z.number().int().min(1).max(24),
  // Daily reset: minutes after midnight, midnight through 6:00 AM. Bounded so
  // "yesterday" can never swallow a working morning. Optional so older
  // clients that do not send it keep saving.
  dayResetMinute: z.number().int().min(0).max(MAX_DAY_RESET_MINUTE).optional(),
});

// --- tasks & projects --------------------------------------------------------

export const projectSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1, "Give the project a name").max(120),
  description: z.string().max(1000).nullable().optional(),
  color: z.string().max(40).default("slate"),
});

export type ProjectInput = z.infer<typeof projectSchema>;

export const taskSchema = z
  .object({
    id: z.string().optional(),
    title: z.string().trim().min(1, "Give the task a title").max(200),
    notes: z.string().max(5000).nullable().optional(),
    projectId: z.string().nullable().optional(),
    parentId: z.string().nullable().optional(),
    priority: z.enum(PRIORITIES).default("medium"),
    dueDate: dayKey.nullable().optional(),
    repeat: z.enum(REPEAT_UNITS).default("none"),
    repeatEvery: z.number().int().min(1).max(365).default(1),
    reminderEnabled: z.boolean().default(false),
    /**
     * Tag NAMES, not ids: a tag is created by typing it. The transform
     * normalises spelling, drops blanks and duplicates, and caps the list, so
     * the action layer only ever sees a clean vocabulary.
     */
    tags: z
      .array(z.string().max(TAG_NAME_MAX * 2))
      .max(TASK_TAG_LIMIT * 4, `Up to ${TASK_TAG_LIMIT} tags per task`)
      .default([])
      .transform((values) => normalizeTagNames(values)),
  })
  .refine((value) => value.repeat === "none" || Boolean(value.dueDate), {
    message: "A repeating task needs a due date to repeat from",
    path: ["repeat"],
  });

export type TaskInput = z.infer<typeof taskSchema>;

// --- finance -----------------------------------------------------------------

/** Cents-precision money, kept finite and inside a sane planetary bound. */
const money = z.number().finite().min(-1_000_000_000_000).max(1_000_000_000_000);

export const financeAccountSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1, "Give the account a name").max(120),
  type: z.enum(ACCOUNT_TYPES).default("checking"),
  currency: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/, "Use a three-letter currency code")
    .transform((value) => value.toUpperCase())
    .default("USD"),
  openingBalance: money.default(0),
  /** Remind when the balance drops below this; null = no low-balance alert. */
  lowBalanceThreshold: money.nullable().optional(),
  /** Utilisation is measured against this; null = not tracked. */
  creditLimit: money
    .refine((value) => value > 0, "The credit limit must be above zero")
    .nullable()
    .optional(),
  /** Day of month the statement payment is due; null = not tracked. */
  statementDueDay: z.number().int().min(1).max(31).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
});

export type FinanceAccountInput = z.infer<typeof financeAccountSchema>;

export const financeTransactionSchema = z
  .object({
    id: z.string().optional(),
    accountId: z.string().min(1, "Pick an account"),
    date: dayKey,
    /** Signed: positive = money in, negative = money out. */
    amount: money,
    payee: z.string().max(200).nullable().optional(),
    category: z.enum(FINANCE_CATEGORIES).default("other"),
    notes: z.string().max(2000).nullable().optional(),
    billId: z.string().nullable().optional(),
  })
  .refine((value) => value.amount !== 0, {
    message: "An amount of zero records nothing",
    path: ["amount"],
  });

export type FinanceTransactionInput = z.infer<typeof financeTransactionSchema>;

export const setAccountBalanceSchema = z.object({
  accountId: z.string().min(1),
  balance: money,
  date: dayKey,
});

export const billSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1, "Give it a name").max(120),
  amount: money.refine((value) => value > 0, "The amount must be above zero"),
  kind: z.enum(BILL_KINDS).default("bill"),
  // Bookkeeping categories are refused: markBillPaid writes the payment into
  // the ledger under the bill's category, and a `transfer`/`adjustment` row
  // would hide real spending from every summary while pairing with nothing.
  category: z
    .enum(FINANCE_CATEGORIES)
    .default("utilities")
    .refine(
      (value) => !isBookkeepingCategory(value),
      "Bills record real spending — pick a spending category",
    ),
  accountId: z.string().nullable().optional(),
  recurrence: z.enum(BILL_RECURRENCES).default("monthly"),
  /** The next due date; on create it anchors the recurrence too. */
  dueDate: dayKey,
  autoPay: z.boolean().default(false),
  reminderEnabled: z.boolean().default(true),
  reminderDaysBefore: z.number().int().min(0).max(60).default(3),
  notes: z.string().max(2000).nullable().optional(),
});

export type BillInput = z.infer<typeof billSchema>;

export const markBillPaidSchema = z.object({
  billId: z.string().min(1),
  /** The day the payment happened (defaults to the user's today in the action). */
  date: dayKey,
  /** Actual amount paid; defaults to the bill's expected amount. */
  amount: money.refine((value) => value > 0, "The amount must be above zero").optional(),
  /** Account it was paid from; defaults to the bill's account. */
  accountId: z.string().nullable().optional(),
  /** Also write the payment into the ledger (needs an account). */
  recordTransaction: z.boolean().default(true),
});

export const savingsGoalSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1, "Give the goal a name").max(120),
  targetAmount: money.refine((value) => value > 0, "The target must be above zero"),
  currentAmount: money.refine((value) => value >= 0, "Cannot be negative").default(0),
  targetDate: dayKey.nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
});

export type SavingsGoalInput = z.infer<typeof savingsGoalSchema>;

export const savingsContributionSchema = z
  .object({
    id: z.string().min(1),
    /** Signed: positive adds to the goal, negative withdraws. */
    amount: money,
  })
  .refine((value) => value.amount !== 0, {
    message: "An amount of zero records nothing",
    path: ["amount"],
  });

/** Moving money between two of your own accounts — same currency only. */
export const transferSchema = z
  .object({
    fromAccountId: z.string().min(1, "Pick the account the money leaves"),
    toAccountId: z.string().min(1, "Pick the account the money enters"),
    amount: money.refine((value) => value > 0, "The amount must be above zero"),
    date: dayKey,
    notes: z.string().max(2000).nullable().optional(),
  })
  .refine((value) => value.fromAccountId !== value.toAccountId, {
    message: "Pick two different accounts",
    path: ["toAccountId"],
  });

export type TransferInput = z.infer<typeof transferSchema>;

/** Candidate lookup for "Mark as transfer" — the window the UI can vary. */
export const transferCandidatesSchema = z.object({
  transactionId: z.string().min(1),
  windowDays: z.number().int().min(1).max(31).optional(),
});

/** Link two existing rows as the two legs of one transfer. */
export const transferLinkSchema = z
  .object({
    transactionId: z.string().min(1),
    counterpartId: z.string().min(1),
  })
  .refine((value) => value.transactionId !== value.counterpartId, {
    message: "Pick two different transactions",
    path: ["counterpartId"],
  });

/** Create the missing leg of a one-sided row in a chosen account. */
export const transferCounterpartSchema = z.object({
  transactionId: z.string().min(1),
  accountId: z.string().min(1, "Pick the counterpart account"),
});

/** Dismiss one suggested pair — it must never be offered again. */
export const transferDismissSchema = z
  .object({
    aId: z.string().min(1),
    bId: z.string().min(1),
  })
  .refine((value) => value.aId !== value.bId, {
    message: "A pair needs two different transactions",
    path: ["bId"],
  });

/** One budget per spending category, measured over a monthly or weekly window. */
export const budgetSchema = z.object({
  id: z.string().optional(),
  category: z.enum(BUDGETABLE_CATEGORIES as [string, ...string[]]),
  amount: money.refine((value) => value > 0, "The target must be above zero"),
  period: z.enum(BUDGET_PERIODS).default("monthly"),
  /** Warn once per period at this share of the target; null = no alert. */
  alertThresholdPercent: z
    .union([
      z.literal(BUDGET_ALERT_THRESHOLDS[0]),
      z.literal(BUDGET_ALERT_THRESHOLDS[1]),
      z.literal(BUDGET_ALERT_THRESHOLDS[2]),
      z.literal(BUDGET_ALERT_THRESHOLDS[3]),
    ])
    .nullable()
    .optional(),
  /** Opt-in: last period's unused amount carries into this one (capped). */
  rollover: z.boolean().default(false),
});

export type BudgetInput = z.infer<typeof budgetSchema>;

// --- documents & renewals ----------------------------------------------------

/** Something with an expiry date worth being reminded about. */
export const documentSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1, "Give it a name").max(120),
  kind: z.enum(DOCUMENT_KINDS).default("other"),
  issuer: z.string().max(120).nullable().optional(),
  expiryDate: dayKey,
  notes: z.string().max(2000).nullable().optional(),
  reminderEnabled: z.boolean().default(true),
  /** Remind this many days before expiry (0 = only on the day). */
  reminderDaysBefore: z.number().int().min(0).max(365).default(30),
});

export type DocumentInput = z.infer<typeof documentSchema>;

/**
 * A CSV import request — preview and commit share it, so what was previewed is
 * exactly what commits. The content cap matches the parser's own bound.
 */
export const financeCsvImportSchema = z.object({
  accountId: z.string().min(1, "Pick an account"),
  fileName: z.string().trim().min(1).max(200),
  content: z.string().min(1, "The file is empty").max(1_000_000),
  /** Override the auto-detected day/month order of slash dates. */
  dateOrder: z.enum(["iso", "mdy", "dmy"]).optional(),
});

export type FinanceCsvImportInput = z.infer<typeof financeCsvImportSchema>;

/**
 * One persisted CSV category mapping: "when the file's category cell says
 * `value`, import as `category`". The value is normalised (trimmed,
 * lowercased) in the action layer; any category is a legal target — mapping a
 * card issuer's "Payment" onto `transfer` is the point, and `other` means
 * "keep as Other and stop offering to map this value".
 */
export const financeCategoryRuleSchema = z.object({
  value: z.string().trim().min(1, "The value to map is empty").max(120),
  category: z.enum(FINANCE_CATEGORIES),
});

export type FinanceCategoryRuleInput = z.infer<typeof financeCategoryRuleSchema>;

// --- inbox -------------------------------------------------------------------

export const inboxItemSchema = z.object({
  id: z.string().optional(),
  title: z.string().trim().min(1, "Write something to capture").max(300),
  notes: z.string().max(5000).nullable().optional(),
});

export type InboxItemInput = z.infer<typeof inboxItemSchema>;

/**
 * Turning a capture into a task. Title/notes default to the item's own; the
 * rest is what the task dialog would have asked anyway.
 */
export const convertInboxItemSchema = z.object({
  id: z.string().min(1),
  title: z.string().trim().min(1, "Give the task a title").max(200).optional(),
  notes: z.string().max(5000).nullable().optional(),
  projectId: z.string().nullable().optional(),
  priority: z.enum(PRIORITIES).default("medium"),
  dueDate: dayKey.nullable().optional(),
});

export type ConvertInboxItemInput = z.infer<typeof convertInboxItemSchema>;

/**
 * Putting a task on the planner: an ordinary planner block on a chosen day,
 * linked back to the task. All-day unless a start time is given.
 */
export const scheduleTaskSchema = z.object({
  taskId: z.string().min(1),
  date: dayKey,
  startMinute: optionalMinute,
  // An end earlier than the start is a cross-midnight block ending on the
  // next calendar day — valid, same as the planner dialog. See
  // src/lib/logic/schedule-span.ts.
  endMinute: optionalMinute,
});

export type ScheduleTaskInput = z.infer<typeof scheduleTaskSchema>;

// --- AI assistant ------------------------------------------------------------

export const assistantSettingsSchema = z.object({
  /** Empty string = not configured; a real value is URL-checked server-side. */
  baseUrl: z.string().trim().max(200),
  model: z.string().trim().max(120).nullable().optional(),
  mode: z.enum(ASSISTANT_MODES),
});
export type AssistantSettingsInput = z.infer<typeof assistantSettingsSchema>;

export const assistantChatSchema = z.object({
  message: z.string().trim().min(1).max(ASSISTANT_LIMITS.maxMessageChars),
  /**
   * Prior turns, client-held. Roles are restricted so a request can never
   * smuggle a system or tool message into the model's context.
   *
   * Over-long history is TRIMMED rather than refused: a conversation that
   * grew past the cap must keep working (the engine re-bounds it anyway), and
   * a hard rejection here would fail every subsequent turn of that
   * conversation, permanently.
   */
  history: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().transform((value) =>
          value.length > ASSISTANT_LIMITS.maxHistoryChars
            ? `${value.slice(0, ASSISTANT_LIMITS.maxHistoryChars)}…`
            : value,
        ),
      }),
    )
    .default([])
    .transform((entries) => entries.slice(-ASSISTANT_LIMITS.maxHistoryMessages)),
});
export type AssistantChatInput = z.infer<typeof assistantChatSchema>;

/** Standard action result — every server action returns this shape. */
export type ActionResult<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; error: string; fieldErrors?: Record<string, string[]> };

export function fail(error: string, fieldErrors?: Record<string, string[]>): ActionResult<never> {
  return { ok: false, error, fieldErrors };
}

export function succeed<T>(data: T): ActionResult<T> {
  return { ok: true, data };
}

/** Turn a Zod failure into an ActionResult without repeating boilerplate. */
export function fromZod(error: z.ZodError): ActionResult<never> {
  const flat = error.flatten();
  const first =
    Object.values(flat.fieldErrors).flat()[0] ?? flat.formErrors[0] ?? "Invalid input";
  return fail(first, flat.fieldErrors as Record<string, string[]>);
}
