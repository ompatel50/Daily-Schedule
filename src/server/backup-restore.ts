import "server-only";

import { createHash } from "node:crypto";

import { Prisma } from "@prisma/client";

import { prisma, prismaIncludingTrashed } from "@/lib/prisma";
import { BACKUP_TABLES, type BackupFile, type BackupTable } from "@/lib/backup-format";
import { purgeGuardFor, SOFT_DELETE_MODELS, type SoftDeleteModel } from "@/lib/soft-delete";

/**
 * Restoring a backup into a *hosted, multi-user* database.
 *
 * The local app restored by upserting every row under its original primary
 * key. In a shared database that is an attack surface: a crafted file
 * carrying someone else's cuids would overwrite their rows and re-point them
 * at the importer. The hosted restore therefore never trusts an id from the
 * file:
 *
 *  1. **Every imported row gets a deterministic new id**,
 *     `hash(userId | oldId)` — so a file's ids can never address another
 *     account's rows, internal relationships survive (every reference is
 *     remapped with the same function), and re-importing the same file is
 *     still idempotent (same input → same ids → duplicates are skipped).
 *  2. **References are resolved strictly inside the file.** A child row
 *     whose parent is not in the file is dropped (required link) or
 *     unlinked (optional link) and reported — it cannot reach across
 *     accounts by construction.
 *  3. **Rows are validated and sanitised before the transaction.** Unknown
 *     columns are dropped and value types are checked against the Prisma
 *     schema (DMMF), so a damaged row is skipped up front and reported —
 *     instead of aborting the Postgres transaction the way an in-transaction
 *     error would.
 *  4. **Writes are batched `createMany … skipDuplicates`** inside one
 *     transaction: a genuine mid-flight failure rolls everything back; a
 *     row that already exists (re-import) or collides with the account's own
 *     data (merge) is skipped without poisoning the transaction.
 *
 * Shared reference data is the one deliberate exception: bundled foods
 * (userId null) already present keep their identity, and provider-cached
 * foods are matched by (provider, externalId) — the same shared-cache
 * behaviour `cacheFood` has — rather than duplicated per import.
 */

// --- id remapping -----------------------------------------------------------

export function remapId(userId: string, oldId: string): string {
  return "i" + createHash("sha256").update(`personal-os-import|${userId}|${oldId}`).digest("hex").slice(0, 24);
}

/**
 * Money restore: a v10-or-older file carries only the legacy float columns —
 * derive the integer cents the app reads (same rounding `toCents` uses). A
 * v11+ file carries both and keeps its own cents.
 */
function ensureCents(
  row: Record<string, unknown>,
  centsKey: string,
  floatKey: string,
): void {
  if (typeof row[centsKey] === "number") return;
  const legacy = row[floatKey];
  row[centsKey] = typeof legacy === "number" ? Math.round(legacy * 100) : null;
}

// --- schema-driven row sanitising ------------------------------------------

const MODEL_BY_TABLE: Record<BackupTable, string> = {
  tags: "Tag",
  foodItems: "FoodItem",
  scheduleTemplates: "ScheduleTemplate",
  habits: "Habit",
  workoutTemplates: "WorkoutTemplate",
  workouts: "Workout",
  workoutSets: "WorkoutSet",
  scheduleItems: "ScheduleItem",
  scheduleItemTags: "ScheduleItemTag",
  habitLogs: "HabitLog",
  meals: "Meal",
  mealEntries: "MealEntry",
  mealTemplates: "MealTemplate",
  mealTemplateItems: "MealTemplateItem",
  recipes: "Recipe",
  recipeIngredients: "RecipeIngredient",
  plannedMeals: "PlannedMeal",
  groceryLists: "GroceryList",
  groceryItems: "GroceryItem",
  healthImportBatches: "HealthImportBatch",
  healthMetrics: "HealthMetric",
  healthRecords: "HealthRecord",
  goals: "Goal",
  goalEntries: "GoalEntry",
  goalMilestones: "GoalMilestone",
  dayTypeOverrides: "DayTypeOverride",
  anomalyPreferences: "AnomalyPreference",
  automationRules: "AutomationRule",
  scheduleRules: "ScheduleRule",
  scheduleRuleDays: "ScheduleRuleDay",
  scheduleOverrides: "ScheduleOverride",
  journalEntries: "JournalEntry",
  reminders: "Reminder",
  reminderDeliveries: "ReminderDelivery",
  favorites: "FavoriteItem",
  projects: "Project",
  tasks: "Task",
  taskTags: "TaskTag",
  financeAccounts: "FinanceAccount",
  financeImportBatches: "FinanceImportBatch",
  bills: "Bill",
  financeTransactions: "FinanceTransaction",
  transferDismissals: "TransferDismissal",
  savingsGoals: "SavingsGoal",
  budgets: "Budget",
  financeCategoryRules: "FinanceCategoryRule",
  billSuggestionDismissals: "BillSuggestionDismissal",
  inboxItems: "InboxItem",
  documents: "LifeDocument",
  seedBatches: "SeedBatch",
  seedRecords: "SeedRecord",
};

interface ScalarField {
  name: string;
  type: string;
  isRequired: boolean;
  hasDefault: boolean;
  isUpdatedAt: boolean;
}

const scalarFieldCache = new Map<string, ScalarField[]>();

function scalarFieldsOf(modelName: string): ScalarField[] {
  const cached = scalarFieldCache.get(modelName);
  if (cached) return cached;
  const model = Prisma.dmmf.datamodel.models.find((m) => m.name === modelName);
  if (!model) throw new Error(`Unknown model ${modelName}`);
  const fields = model.fields
    .filter((f) => f.kind === "scalar")
    .map((f) => ({
      name: f.name,
      type: f.type,
      isRequired: f.isRequired,
      hasDefault: f.hasDefaultValue,
      isUpdatedAt: Boolean(f.isUpdatedAt),
    }));
  scalarFieldCache.set(modelName, fields);
  return fields;
}

/**
 * Keep only known scalar columns, coerce DateTime strings, and type-check
 * everything. Returns null when the row is unusable (missing/invalid required
 * value) — the caller counts and reports it instead of importing garbage.
 */
function sanitizeRow(table: BackupTable, raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const field of scalarFieldsOf(MODEL_BY_TABLE[table])) {
    let value = source[field.name];
    if (value === undefined) {
      // `updatedAt` is auto-filled; anything else required without a default
      // makes the row unusable.
      if (field.isRequired && !field.hasDefault && !field.isUpdatedAt) return null;
      continue;
    }
    if (value === null) {
      if (field.isRequired && !field.hasDefault && !field.isUpdatedAt) return null;
      if (field.isRequired) continue; // let the default fill it
      out[field.name] = null;
      continue;
    }
    switch (field.type) {
      case "String":
        if (typeof value !== "string") return null;
        break;
      case "Int":
        if (typeof value !== "number" || !Number.isFinite(value)) return null;
        value = Math.trunc(value);
        break;
      case "Float":
        if (typeof value !== "number" || !Number.isFinite(value)) return null;
        break;
      case "Boolean":
        if (typeof value !== "boolean") return null;
        break;
      case "DateTime": {
        const date = value instanceof Date ? value : new Date(String(value));
        if (Number.isNaN(date.getTime())) return null;
        value = date;
        break;
      }
      case "BigInt": {
        // JSON has no BigInt, so the export writes a number and an older or
        // hand-edited file may carry a numeric string. Both convert; anything
        // fractional, negative or unparseable makes the row unusable.
        if (typeof value === "bigint") break;
        const numeric =
          typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
        if (!Number.isFinite(numeric) || numeric < 0 || !Number.isInteger(numeric)) return null;
        value = BigInt(numeric);
        break;
      }
      default:
        return null;
    }
    out[field.name] = value;
  }
  return out;
}

// --- the import itself ------------------------------------------------------

export interface TableOutcome {
  table: string;
  inFile: number;
  created: number;
  /** Rows already present (re-import) or colliding with existing data. */
  skipped: number;
  /** Rows dropped before the transaction: damaged, or dangling references. */
  dropped: number;
}

export interface ImportReport {
  mode: "merge" | "replace";
  importedAt: string;
  fileVersion: number;
  perTable: TableOutcome[];
  totalCreated: number;
  totalSkipped: number;
  totalDropped: number;
  profileApplied: boolean;
  /** Per-table row counts owned by the account after the import. */
  verification: Record<string, number>;
  warnings: string[];
}

type Row = Record<string, unknown>;

interface PreparedTable {
  table: BackupTable;
  rows: Row[];
  inFile: number;
  dropped: number;
  /** Rows resolved onto shared records that already exist (bundled foods). */
  reusedShared?: number;
}

/** Fields of the User row a backup is allowed to bring along. */
const SAFE_PROFILE_FIELDS = [
  "name",
  "timezone",
  "birthDate",
  "heightCm",
  "sex",
  "activityLevel",
  "theme",
  "weekStartsOn",
  "unitSystem",
  "dayStartHour",
  "dayEndHour",
  "dayResetMinute",
  "scoreWeights",
  "scoreOptionalTasks",
  "onboardingState",
  // Parsed defensively on read (parseQuickTapPresets) — a hand-edited
  // backup can only fall back to the defaults, never break a page.
  "quickTapPresets",
] as const;

export async function restoreBackupForUser(
  userId: string,
  file: BackupFile,
  mode: "merge" | "replace",
): Promise<{ report: ImportReport }> {
  const data = file.data ?? {};
  const warnings: string[] = [];
  const map = (oldId: unknown): string | null =>
    typeof oldId === "string" && oldId.length > 0 ? remapId(userId, oldId) : null;

  // ---- collect the file's own id space, table by table ----------------------
  const rowsOf = (table: BackupTable): unknown[] =>
    Array.isArray(data[table]) ? (data[table] as unknown[]) : [];

  const fileIds = new Map<BackupTable, Set<string>>();
  for (const table of BACKUP_TABLES) {
    const ids = new Set<string>();
    for (const raw of rowsOf(table)) {
      const id = (raw as Row)?.id;
      if (typeof id === "string") ids.add(id);
    }
    fileIds.set(table, ids);
  }
  const inFile = (table: BackupTable, id: unknown): boolean =>
    typeof id === "string" && (fileIds.get(table)?.has(id) ?? false);

  // ---- shared foods: resolve identity against the existing database ---------
  // oldFoodId → the id meal entries should reference after import.
  const foodIdMap = new Map<string, string>();
  const foodRowsRaw = rowsOf("foodItems") as Row[];
  const globalCandidates = foodRowsRaw
    .filter((row) => row.userId === null && typeof row.id === "string")
    .map((row) => row.id as string);
  const existingGlobal = globalCandidates.length
    ? await prisma.foodItem.findMany({
        where: { id: { in: globalCandidates }, userId: null },
        select: { id: true },
      })
    : [];
  const keepGlobal = new Set(existingGlobal.map((row) => row.id));

  const externalKeys = foodRowsRaw
    .filter((row) => typeof row.externalId === "string" && typeof row.provider === "string")
    .map((row) => ({ provider: row.provider as string, externalId: row.externalId as string }));
  const existingExternal = externalKeys.length
    ? await prisma.foodItem.findMany({
        // Only genuinely GLOBAL cache rows are reusable across accounts.
        // Without the userId filter, a (provider, externalId) key held by
        // another user's personal row would attach this import's meals to
        // that row — cross-tenant references, and their replace-mode
        // restore would then brick on the MealEntry Restrict FK.
        where: {
          userId: null,
          OR: externalKeys.map((key) => ({ provider: key.provider, externalId: key.externalId })),
        },
        select: { id: true, provider: true, externalId: true },
      })
    : [];
  const byExternal = new Map(existingExternal.map((row) => [`${row.provider}|${row.externalId}`, row.id]));

  const foodRowsToCreate: Row[] = [];
  for (const raw of foodRowsRaw) {
    const sanitized = sanitizeRow("foodItems", raw);
    if (!sanitized || typeof sanitized.id !== "string") continue;
    const oldId = sanitized.id;

    if (keepGlobal.has(oldId)) {
      // A bundled food that already exists — reuse it, never modify it.
      foodIdMap.set(oldId, oldId);
      continue;
    }
    const externalKey =
      typeof sanitized.provider === "string" && typeof sanitized.externalId === "string"
        ? `${sanitized.provider}|${sanitized.externalId}`
        : null;
    if (externalKey && byExternal.has(externalKey)) {
      // The shared provider cache already has this food — reuse, never modify.
      foodIdMap.set(oldId, byExternal.get(externalKey)!);
      continue;
    }

    const newId = remapId(userId, oldId);
    foodIdMap.set(oldId, newId);
    // Every row created from a user's file belongs to that user. A restore
    // must never write into the shared userId:null cache — a crafted backup
    // could otherwise plant "provider" rows (fake macros, hijacked barcodes,
    // verified flags) that every account on the server would see and that
    // would pre-empt the real provider result forever. Any row still
    // carrying an externalId here (it matched no real global row above) also
    // loses it: that identity slot is reserved for data the server actually
    // fetched from the provider, and NULLS-DISTINCT semantics keep stripped
    // copies from ever colliding with it or each other. Keyed on externalId
    // ALONE, not the (provider, externalId) pair — `provider` has a schema
    // default, so a crafted row can omit it while keeping an externalId, and
    // keying on the pair would let that row through to squat the
    // ("local", externalId) global slot (after which a second import of the
    // same file would abort on the meal-entry FK). The meal history behind
    // it is untouched — entries carry their own frozen nutrition snapshot.
    foodRowsToCreate.push({
      ...sanitized,
      id: newId,
      userId,
      ...(typeof sanitized.externalId === "string" ? { externalId: null, cached: false } : {}),
    });
  }

  // ---- per-table preparation -------------------------------------------------
  const prepared: PreparedTable[] = [];

  function prepare(
    table: BackupTable,
    transform: (row: Row) => Row | null,
  ): void {
    const raws = rowsOf(table);
    let dropped = 0;
    const rows: Row[] = [];
    for (const raw of raws) {
      const sanitized = sanitizeRow(table, raw);
      if (!sanitized) {
        dropped += 1;
        continue;
      }
      const result = transform(sanitized);
      if (!result) {
        dropped += 1;
        continue;
      }
      rows.push(result);
    }
    prepared.push({ table, rows, inFile: raws.length, dropped });
  }

  const own = (row: Row): Row => ({ ...row, userId });
  const withId = (row: Row): Row | null =>
    typeof row.id === "string" ? { ...row, id: remapId(userId, row.id as string) } : null;

  prepare("tags", (row) => {
    const mapped = withId(row);
    return mapped ? own(mapped) : null;
  });

  // Foods were resolved above (shared-data identity needs database lookups).
  prepared.push({
    table: "foodItems",
    rows: foodRowsToCreate,
    inFile: foodRowsRaw.length,
    dropped: foodRowsRaw.length - foodIdMap.size,
    reusedShared: foodIdMap.size - foodRowsToCreate.length,
  });

  prepare("scheduleTemplates", (row) => {
    const mapped = withId(row);
    return mapped ? own(mapped) : null;
  });

  prepare("habits", (row) => {
    const mapped = withId(row);
    return mapped ? own(mapped) : null;
  });

  prepare("workoutTemplates", (row) => {
    const mapped = withId(row);
    return mapped ? own(mapped) : null;
  });

  prepare("workouts", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    mapped.templateId = inFile("workoutTemplates", row.templateId) ? map(row.templateId) : null;
    mapped.importBatchId = inFile("healthImportBatches", row.importBatchId)
      ? map(row.importBatchId)
      : null;
    return own(mapped);
  });

  prepare("workoutSets", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    if (!inFile("workouts", row.workoutId)) return null; // dangling — refuse
    mapped.workoutId = map(row.workoutId);
    return mapped;
  });

  // Meals must exist before the schedule items that link to them — the
  // write order below follows real foreign keys, not the export order.
  prepare("meals", (row) => {
    const mapped = withId(row);
    return mapped ? own(mapped) : null;
  });

  prepare("mealEntries", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    if (!inFile("meals", row.mealId)) return null;
    const food = typeof row.foodItemId === "string" ? foodIdMap.get(row.foodItemId) : undefined;
    if (!food) return null; // an entry must point at a food we actually have
    mapped.mealId = map(row.mealId);
    mapped.foodItemId = food;
    return mapped;
  });

  prepare("mealTemplates", (row) => {
    const mapped = withId(row);
    return mapped ? own(mapped) : null;
  });

  prepare("mealTemplateItems", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    if (!inFile("mealTemplates", row.templateId)) return null;
    const food = typeof row.foodItemId === "string" ? foodIdMap.get(row.foodItemId) : undefined;
    if (!food) return null;
    mapped.templateId = map(row.templateId);
    mapped.foodItemId = food;
    return mapped;
  });

  // A recipe's backing food is always the user's own row (remapped above);
  // a recipe whose food did not make it is dropped with its ingredients.
  prepare("recipes", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    const food = typeof row.foodItemId === "string" ? foodIdMap.get(row.foodItemId) : undefined;
    if (!food) return null;
    mapped.foodItemId = food;
    return own(mapped);
  });

  const recipeKept = new Set(
    (prepared.find((entry) => entry.table === "recipes")?.rows ?? []).map((row) => row.id as string),
  );
  prepare("recipeIngredients", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    const recipeId = inFile("recipes", row.recipeId) ? map(row.recipeId) : null;
    if (!recipeId || !recipeKept.has(recipeId)) return null;
    const food = typeof row.foodItemId === "string" ? foodIdMap.get(row.foodItemId) : undefined;
    if (!food) return null;
    mapped.recipeId = recipeId;
    mapped.foodItemId = food;
    return mapped;
  });

  prepare("plannedMeals", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    const food = typeof row.foodItemId === "string" ? foodIdMap.get(row.foodItemId) : undefined;
    if (!food) return null;
    mapped.foodItemId = food;
    mapped.templateId = inFile("mealTemplates", row.templateId) ? map(row.templateId) : null;
    // The logged entry is a loose link (no FK): keep it only if it came along.
    mapped.mealEntryId = inFile("mealEntries", row.mealEntryId) ? map(row.mealEntryId) : null;
    return own(mapped);
  });

  prepare("groceryLists", (row) => {
    const mapped = withId(row);
    return mapped ? own(mapped) : null;
  });

  prepare("groceryItems", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    if (!inFile("groceryLists", row.listId)) return null;
    mapped.listId = map(row.listId);
    mapped.foodItemId =
      typeof row.foodItemId === "string" ? (foodIdMap.get(row.foodItemId) ?? null) : null;
    return mapped;
  });

  // Projects and tasks come before schedule items: a planner block may link
  // back to the task it was created from, and the task row must exist first.
  prepare("projects", (row) => {
    const mapped = withId(row);
    return mapped ? own(mapped) : null;
  });

  prepare("tasks", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    // A task survives losing its project or parent (optional links), but a
    // foreign id must never survive into this account.
    mapped.projectId = inFile("projects", row.projectId) ? map(row.projectId) : null;
    mapped.parentId = inFile("tasks", row.parentId) ? map(row.parentId) : null;
    return own(mapped);
  });

  // A tag link only survives when BOTH ends travelled in the same file — the
  // same rule the planner's tag join has always used.
  prepare("taskTags", (row) => {
    if (!inFile("tasks", row.taskId) || !inFile("tags", row.tagId)) return null;
    return { taskId: map(row.taskId), tagId: map(row.tagId) };
  });

  prepare("scheduleItems", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    mapped.habitId = inFile("habits", row.habitId) ? map(row.habitId) : null;
    mapped.workoutId = inFile("workouts", row.workoutId) ? map(row.workoutId) : null;
    mapped.mealId = inFile("meals", row.mealId) ? map(row.mealId) : null;
    mapped.templateId = inFile("scheduleTemplates", row.templateId) ? map(row.templateId) : null;
    mapped.seriesId = inFile("scheduleItems", row.seriesId) ? map(row.seriesId) : null;
    mapped.taskId = inFile("tasks", row.taskId) ? map(row.taskId) : null;
    return own(mapped);
  });

  prepare("scheduleItemTags", (row) => {
    if (!inFile("scheduleItems", row.scheduleItemId) || !inFile("tags", row.tagId)) return null;
    return { scheduleItemId: map(row.scheduleItemId), tagId: map(row.tagId) };
  });

  prepare("habitLogs", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    if (!inFile("habits", row.habitId)) return null;
    mapped.habitId = map(row.habitId);
    return own(mapped);
  });

  prepare("healthImportBatches", (row) => {
    const mapped = withId(row);
    return mapped ? own(mapped) : null;
  });

  prepare("healthMetrics", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    mapped.batchId = inFile("healthImportBatches", row.batchId) ? map(row.batchId) : null;
    return own(mapped);
  });

  prepare("healthRecords", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    // A record survives losing its batch (optional link); a foreign batch id
    // must never survive into this account.
    mapped.batchId = inFile("healthImportBatches", row.batchId) ? map(row.batchId) : null;
    return own(mapped);
  });

  prepare("goals", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    // A habit-sourced goal keeps its link only when that habit travelled in
    // the same file; a foreign id must never survive into this account.
    mapped.sourceRef = inFile("habits", row.sourceRef) ? map(row.sourceRef) : null;
    return own(mapped);
  });

  prepare("goalEntries", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    if (!inFile("goals", row.goalId)) return null;
    mapped.goalId = map(row.goalId);
    return own(mapped);
  });

  prepare("goalMilestones", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    if (!inFile("goals", row.goalId)) return null;
    mapped.goalId = map(row.goalId);
    return own(mapped);
  });

  // Day-type overrides are plain per-user, per-day rows — no foreign keys
  // beyond the owner.
  prepare("dayTypeOverrides", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    return own(mapped);
  });

  // Anomaly preferences: same shape — one row per category, owner-only.
  prepare("anomalyPreferences", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    return own(mapped);
  });

  // Automation rules restore DISABLED with their review cleared: a rule may
  // only run after a dry run against THIS account's data (the mandatory
  // pre-enable review). Health/failure counters reset with it.
  prepare("automationRules", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    mapped.enabled = false;
    mapped.reviewedHash = null;
    mapped.consecutiveFailures = 0;
    mapped.disabledReason = null;
    mapped.lastRunAt = null;
    mapped.lastStatus = null;
    return own(mapped);
  });

  const mapOwner = (row: Row): { ownerId: string } | null => {
    if (row.ownerType === "goal" && inFile("goals", row.ownerId)) {
      return { ownerId: map(row.ownerId)! };
    }
    if (row.ownerType === "habit" && inFile("habits", row.ownerId)) {
      return { ownerId: map(row.ownerId)! };
    }
    return null;
  };

  prepare("scheduleRules", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    const owner = mapOwner(row);
    if (!owner) return null;
    mapped.ownerId = owner.ownerId;
    return own(mapped);
  });

  prepare("scheduleRuleDays", (row) => {
    if (!inFile("scheduleRules", row.ruleId)) return null;
    return { ...row, ruleId: map(row.ruleId) };
  });

  prepare("scheduleOverrides", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    const owner = mapOwner(row);
    if (!owner) return null;
    mapped.ownerId = owner.ownerId;
    return own(mapped);
  });

  prepare("journalEntries", (row) => {
    const mapped = withId(row);
    return mapped ? own(mapped) : null;
  });

  prepare("reminders", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    mapped.scheduleItemId = inFile("scheduleItems", row.scheduleItemId)
      ? map(row.scheduleItemId)
      : null;
    return own(mapped);
  });

  prepare("reminderDeliveries", (row) => {
    const mapped = withId(row);
    if (!mapped || typeof mapped.key !== "string") return null;
    // Delivery keys embed record ids (`habit:<id>:<date>`); remap the embedded
    // id so "already delivered" still means the right occurrence.
    const match = /^(habit|goal|reminder|bill|task|low_balance):([^:]+):(.*)$/.exec(mapped.key);
    if (match) {
      mapped.key = `${match[1]}:${remapId(userId, match[2])}:${match[3]}`;
    }
    return own(mapped);
  });

  prepare("favorites", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    const kind = row.kind;
    if (kind === "food") {
      const food = typeof row.refId === "string" ? foodIdMap.get(row.refId) : undefined;
      if (!food) return null;
      mapped.refId = food;
    } else {
      const table =
        kind === "workout_template"
          ? ("workoutTemplates" as const)
          : kind === "meal_template"
            ? ("mealTemplates" as const)
            : kind === "schedule_template"
              ? ("scheduleTemplates" as const)
              : kind === "habit"
                ? ("habits" as const)
                : null;
      if (!table || !inFile(table, row.refId)) return null;
      mapped.refId = map(row.refId);
    }
    return own(mapped);
  });

  prepare("financeAccounts", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    ensureCents(mapped, "openingBalanceCents", "openingBalance");
    ensureCents(mapped, "lowBalanceThresholdCents", "lowBalanceThreshold");
    ensureCents(mapped, "creditLimitCents", "creditLimit");
    return own(mapped);
  });

  prepare("financeImportBatches", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    // The audit record survives losing its account (optional link).
    mapped.accountId = inFile("financeAccounts", row.accountId) ? map(row.accountId) : null;
    return own(mapped);
  });

  prepare("bills", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    mapped.accountId = inFile("financeAccounts", row.accountId) ? map(row.accountId) : null;
    ensureCents(mapped, "amountCents", "amount");
    return own(mapped);
  });

  prepare("financeTransactions", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    // A ledger row without its account is meaningless — drop it.
    if (!inFile("financeAccounts", row.accountId)) return null;
    mapped.accountId = map(row.accountId);
    mapped.billId = inFile("bills", row.billId) ? map(row.billId) : null;
    mapped.importBatchId = inFile("financeImportBatches", row.importBatchId)
      ? map(row.importBatchId)
      : null;
    // importKey embeds the account id (`v1|<accountId>|…`); remap that
    // segment the same way accountId itself is remapped — like the delivery
    // keys above — so a CSV re-imported AFTER a restore still dedups
    // row-for-row instead of double-counting the ledger. Ids never contain
    // "|", so splitting on the first two pipes is safe even for payees that
    // do.
    if (typeof mapped.importKey === "string") {
      const keyMatch = /^v1\|([^|]+)\|([\s\S]*)$/.exec(mapped.importKey);
      if (keyMatch && inFile("financeAccounts", keyMatch[1])) {
        mapped.importKey = `v1|${map(keyMatch[1])}|${keyMatch[2]}`;
      }
    }
    // Not a row id, but remapped with the same function anyway: the pair
    // keeps pairing (both legs remap identically) and a file value can never
    // collide with a group this account created live.
    mapped.transferGroupId =
      typeof row.transferGroupId === "string" && row.transferGroupId.length > 0
        ? remapId(userId, row.transferGroupId)
        : null;
    ensureCents(mapped, "amountCents", "amount");
    return own(mapped);
  });

  prepare("transferDismissals", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    // A dismissal is meaningless without both of its rows in the file.
    if (!inFile("financeTransactions", row.aId) || !inFile("financeTransactions", row.bId)) {
      return null;
    }
    const first = map(row.aId as string);
    const second = map(row.bId as string);
    if (!first || !second) return null;
    // Remapping can flip lexical order — re-canonicalise (aId < bId), the
    // invariant the unique index and the pair key rely on.
    mapped.aId = first < second ? first : second;
    mapped.bId = first < second ? second : first;
    return own(mapped);
  });

  prepare("savingsGoals", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    ensureCents(mapped, "targetAmountCents", "targetAmount");
    ensureCents(mapped, "currentAmountCents", "currentAmount");
    return own(mapped);
  });

  prepare("budgets", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    ensureCents(mapped, "amountCents", "amount");
    return own(mapped);
  });

  prepare("financeCategoryRules", (row) => {
    const mapped = withId(row);
    return mapped ? own(mapped) : null;
  });

  prepare("billSuggestionDismissals", (row) => {
    const mapped = withId(row);
    return mapped ? own(mapped) : null;
  });

  prepare("inboxItems", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    // The converted-to-task link is optional; a foreign id never survives.
    mapped.taskId = inFile("tasks", row.taskId) ? map(row.taskId) : null;
    return own(mapped);
  });

  prepare("documents", (row) => {
    const mapped = withId(row);
    return mapped ? own(mapped) : null;
  });

  prepare("seedBatches", (row) => {
    const mapped = withId(row);
    return mapped ? own(mapped) : null;
  });

  const SEED_MODEL_TO_TABLE: Record<string, BackupTable> = Object.fromEntries(
    Object.entries(MODEL_BY_TABLE).map(([table, model]) => [model, table as BackupTable]),
  );
  prepare("seedRecords", (row) => {
    const mapped = withId(row);
    if (!mapped) return null;
    if (!inFile("seedBatches", row.batchId)) return null;
    const table = typeof row.model === "string" ? SEED_MODEL_TO_TABLE[row.model] : undefined;
    if (!table || !inFile(table, row.recordId)) return null;
    mapped.batchId = map(row.batchId);
    mapped.recordId =
      table === "foodItems" ? (foodIdMap.get(row.recordId as string) ?? null) : map(row.recordId);
    if (!mapped.recordId) return null;
    return mapped;
  });

  // ---- user profile ----------------------------------------------------------
  const users = Array.isArray(data.users) ? (data.users as Row[]) : [];
  const profileSource = users[0];
  let profileData: Row | null = null;
  if (profileSource && typeof profileSource === "object") {
    const userFields = new Map(scalarFieldsOf("User").map((f) => [f.name, f]));
    profileData = {};
    for (const key of SAFE_PROFILE_FIELDS) {
      const field = userFields.get(key);
      const value = profileSource[key];
      if (!field || value === undefined) continue;
      if (value === null) {
        if (!field.isRequired) profileData[key] = null;
        continue;
      }
      const expected =
        field.type === "String"
          ? "string"
          : field.type === "Boolean"
            ? "boolean"
            : field.type === "Int" || field.type === "Float"
              ? "number"
              : null;
      if (expected && typeof value === expected) profileData[key] = value;
    }
    if (Object.keys(profileData).length === 0) profileData = null;
  }

  // ---- the transaction -------------------------------------------------------
  const outcomes: TableOutcome[] = [];

  // The RAW client's transaction, deliberately (src/lib/soft-delete.ts):
  // replace-mode must wipe trashed rows too (a guarded delete would leave
  // them holding unique keys the restore is about to re-insert), and the
  // verification counts below must count what is really in the tables.
  await prismaIncludingTrashed.$transaction(
    async (db) => {
      // Restored tables start from a clean Trash in BOTH modes: a trashed
      // row still holds its unique keys (import keys, budget categories,
      // journal dates…) and would fail the insert. Backups exclude trashed
      // rows by design, so this only drops rows already headed for the
      // 30-day purge.
      for (const { table, rows } of prepared) {
        if (rows.length === 0) continue;
        const model = MODEL_BY_TABLE[table];
        if (!SOFT_DELETE_MODELS.has(model)) continue;
        const delegate = (model[0].toLowerCase() + model.slice(1)) as "task";
        await db[delegate].deleteMany({
          where: { userId, deletedAt: { not: null }, ...purgeGuardFor(model as SoftDeleteModel) },
        });
      }

      if (mode === "replace") {
        // Children before parents. Every delete is scoped to this user.
        await db.scheduleItemTag.deleteMany({ where: { scheduleItem: { userId } } });
        await db.mealEntry.deleteMany({ where: { meal: { userId } } });
        await db.mealTemplateItem.deleteMany({ where: { template: { userId } } });
        await db.workoutSet.deleteMany({ where: { workout: { userId } } });
        await db.scheduleItem.deleteMany({ where: { userId } });
        await db.meal.deleteMany({ where: { userId } });
        await db.mealTemplate.deleteMany({ where: { userId } });
        await db.groceryItem.deleteMany({ where: { list: { userId } } });
        await db.groceryList.deleteMany({ where: { userId } });
        await db.plannedMeal.deleteMany({ where: { userId } });
        await db.recipeIngredient.deleteMany({ where: { recipe: { userId } } });
        await db.recipe.deleteMany({ where: { userId } });
        await db.workout.deleteMany({ where: { userId } });
        await db.workoutTemplate.deleteMany({ where: { userId } });
        await db.habitLog.deleteMany({ where: { userId } });
        await db.habit.deleteMany({ where: { userId } });
        await db.healthMetric.deleteMany({ where: { userId } });
        await db.healthRecord.deleteMany({ where: { userId } });
        await db.healthImportBatch.deleteMany({ where: { userId } });
        await db.journalEntry.deleteMany({ where: { userId } });
        await db.reminder.deleteMany({ where: { userId } });
        await db.reminderDelivery.deleteMany({ where: { userId } });
        await db.favoriteItem.deleteMany({ where: { userId } });
        await db.transferDismissal.deleteMany({ where: { userId } });
        await db.financeTransaction.deleteMany({ where: { userId } });
        await db.bill.deleteMany({ where: { userId } });
        await db.financeImportBatch.deleteMany({ where: { userId } });
        await db.financeAccount.deleteMany({ where: { userId } });
        await db.savingsGoal.deleteMany({ where: { userId } });
        await db.budget.deleteMany({ where: { userId } });
        await db.financeCategoryRule.deleteMany({ where: { userId } });
        await db.billSuggestionDismissal.deleteMany({ where: { userId } });
        await db.task.deleteMany({ where: { userId } });
        await db.project.deleteMany({ where: { userId } });
        await db.inboxItem.deleteMany({ where: { userId } });
        await db.goalEntry.deleteMany({ where: { userId } });
        await db.goalMilestone.deleteMany({ where: { userId } });
        await db.goal.deleteMany({ where: { userId } });
        await db.scheduleRuleDay.deleteMany({ where: { rule: { userId } } });
        await db.scheduleRule.deleteMany({ where: { userId } });
        await db.scheduleOverride.deleteMany({ where: { userId } });
        await db.seedRecord.deleteMany({ where: { batch: { userId } } });
        await db.seedBatch.deleteMany({ where: { userId } });
        await db.tag.deleteMany({ where: { userId } });
        await db.foodItem.deleteMany({ where: { userId } });
        await db.calendarDaySummary.deleteMany({ where: { userId } });
      }

      for (const { table, rows, inFile: fileCount, dropped, reusedShared } of prepared) {
        let created = 0;
        if (rows.length > 0) {
          if (table === "scheduleItems") {
            // Series children reference their parent row — parents first.
            const parents = rows.filter((row) => !row.seriesId);
            const children = rows.filter((row) => row.seriesId);
            const first = await db.scheduleItem.createMany({
              data: parents as never,
              skipDuplicates: true,
            });
            const second = children.length
              ? await db.scheduleItem.createMany({ data: children as never, skipDuplicates: true })
              : { count: 0 };
            created = first.count + second.count;
          } else if (table === "tasks") {
            // Subtasks reference their parent row — same split as series items.
            const parents = rows.filter((row) => !row.parentId);
            const children = rows.filter((row) => row.parentId);
            const first = await db.task.createMany({ data: parents as never, skipDuplicates: true });
            const second = children.length
              ? await db.task.createMany({ data: children as never, skipDuplicates: true })
              : { count: 0 };
            created = first.count + second.count;
          } else {
            const delegate = db[
              (MODEL_BY_TABLE[table][0].toLowerCase() +
                MODEL_BY_TABLE[table].slice(1)) as "tag"
            ] as unknown as {
              createMany: (args: { data: unknown; skipDuplicates: boolean }) => Promise<{ count: number }>;
            };
            const result = await delegate.createMany({ data: rows, skipDuplicates: true });
            created = result.count;
          }
        }
        outcomes.push({
          table,
          inFile: fileCount,
          created,
          // "Skipped" = already present: duplicate rows within this account,
          // plus shared records the file resolved onto without touching.
          skipped: rows.length - created + (reusedShared ?? 0),
          dropped,
        });
      }

      if (profileData) {
        await db.user.update({ where: { id: userId }, data: profileData as never });
      }

      // A v1 backup carries no schedules. Anything that arrives without one
      // gets an every-day rule effective from its own start date — which is
      // exactly how it behaved in the version that wrote the file.
      await backfillMissingSchedules(db, userId);
    },
    { timeout: 300_000 },
  );

  const verification: Record<string, number> = {
    tags: await prisma.tag.count({ where: { userId } }),
    foodItems: await prisma.foodItem.count({ where: { userId } }),
    scheduleTemplates: await prisma.scheduleTemplate.count({ where: { userId } }),
    habits: await prisma.habit.count({ where: { userId } }),
    workoutTemplates: await prisma.workoutTemplate.count({ where: { userId } }),
    workouts: await prisma.workout.count({ where: { userId } }),
    workoutSets: await prisma.workoutSet.count({ where: { workout: { userId } } }),
    scheduleItems: await prisma.scheduleItem.count({ where: { userId } }),
    habitLogs: await prisma.habitLog.count({ where: { userId } }),
    meals: await prisma.meal.count({ where: { userId } }),
    mealEntries: await prisma.mealEntry.count({ where: { meal: { userId } } }),
    mealTemplates: await prisma.mealTemplate.count({ where: { userId } }),
    recipes: await prisma.recipe.count({ where: { userId } }),
    recipeIngredients: await prisma.recipeIngredient.count({ where: { recipe: { userId } } }),
    plannedMeals: await prisma.plannedMeal.count({ where: { userId } }),
    groceryLists: await prisma.groceryList.count({ where: { userId } }),
    groceryItems: await prisma.groceryItem.count({ where: { list: { userId } } }),
    healthImportBatches: await prisma.healthImportBatch.count({ where: { userId } }),
    healthMetrics: await prisma.healthMetric.count({ where: { userId } }),
    healthRecords: await prisma.healthRecord.count({ where: { userId } }),
    goals: await prisma.goal.count({ where: { userId } }),
    goalEntries: await prisma.goalEntry.count({ where: { userId } }),
    goalMilestones: await prisma.goalMilestone.count({ where: { userId } }),
    scheduleRules: await prisma.scheduleRule.count({ where: { userId } }),
    scheduleOverrides: await prisma.scheduleOverride.count({ where: { userId } }),
    journalEntries: await prisma.journalEntry.count({ where: { userId } }),
    reminders: await prisma.reminder.count({ where: { userId } }),
    favorites: await prisma.favoriteItem.count({ where: { userId } }),
    projects: await prisma.project.count({ where: { userId } }),
    tasks: await prisma.task.count({ where: { userId } }),
    financeAccounts: await prisma.financeAccount.count({ where: { userId } }),
    financeImportBatches: await prisma.financeImportBatch.count({ where: { userId } }),
    bills: await prisma.bill.count({ where: { userId } }),
    financeTransactions: await prisma.financeTransaction.count({ where: { userId } }),
    transferDismissals: await prisma.transferDismissal.count({ where: { userId } }),
    savingsGoals: await prisma.savingsGoal.count({ where: { userId } }),
    budgets: await prisma.budget.count({ where: { userId } }),
    financeCategoryRules: await prisma.financeCategoryRule.count({ where: { userId } }),
    billSuggestionDismissals: await prisma.billSuggestionDismissal.count({ where: { userId } }),
    inboxItems: await prisma.inboxItem.count({ where: { userId } }),
    taskTags: await prisma.taskTag.count({ where: { task: { userId } } }),
    documents: await prisma.lifeDocument.count({ where: { userId } }),
  };

  const report: ImportReport = {
    mode,
    importedAt: new Date().toISOString(),
    fileVersion: file.version,
    perTable: outcomes,
    totalCreated: outcomes.reduce((sum, o) => sum + o.created, 0),
    totalSkipped: outcomes.reduce((sum, o) => sum + o.skipped, 0),
    totalDropped: outcomes.reduce((sum, o) => sum + o.dropped, 0),
    profileApplied: profileData !== null,
    verification,
    warnings,
  };

  return { report };
}

type DbClient = Parameters<Parameters<typeof prismaIncludingTrashed.$transaction>[0]>[0];

/**
 * Give any goal or habit that arrived without a schedule an every-day rule.
 * Idempotent, and only ever *adds* — a record that already has a schedule is
 * left completely alone.
 */
export async function backfillMissingSchedules(db: DbClient, userId: string): Promise<void> {
  const [goals, habits, rules] = await Promise.all([
    db.goal.findMany({
      where: { userId },
      select: { id: true, startDate: true, createdAt: true, active: true, endDate: true },
    }),
    db.habit.findMany({
      where: { userId },
      select: { id: true, startDate: true, endDate: true, archived: true, timeOfDay: true },
    }),
    db.scheduleRule.findMany({ where: { userId }, select: { ownerType: true, ownerId: true } }),
  ]);

  const have = new Set(rules.map((rule) => `${rule.ownerType}:${rule.ownerId}`));
  const dayKey = (date: Date) =>
    `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

  for (const goal of goals) {
    if (have.has(`goal:${goal.id}`)) continue;
    await db.scheduleRule.create({
      data: {
        userId,
        ownerType: "goal",
        ownerId: goal.id,
        effectiveFrom: goal.startDate ?? dayKey(goal.createdAt),
        effectiveTo: goal.endDate,
        mode: "every_day",
        enabled: goal.active,
      },
    });
  }

  for (const habit of habits) {
    if (have.has(`habit:${habit.id}`)) continue;
    await db.scheduleRule.create({
      data: {
        userId,
        ownerType: "habit",
        ownerId: habit.id,
        effectiveFrom: habit.startDate,
        effectiveTo: habit.endDate,
        mode: "every_day",
        enabled: !habit.archived,
        daypart: habit.timeOfDay,
      },
    });
  }
}
