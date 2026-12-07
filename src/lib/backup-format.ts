/**
 * Backup format.
 *
 * A backup is one account's records, every table serialised as JSON, in the
 * ids the exporting app used. On import those ids are never trusted: the
 * hosted restore (src/server/backup-restore.ts) deterministically remaps
 * every id into the authenticated account, which preserves all internal
 * relationships, keeps re-importing the same file a no-op rather than a
 * duplicate, and makes it structurally impossible for a file to address
 * another account's rows.
 *
 * Lives outside the `"use server"` module because a server-actions file may
 * only export async functions.
 *
 * ## Versions
 *
 * v1 — the original tables.
 * v2 — adds the shared scheduling tables (`scheduleRules`, `scheduleRuleDays`,
 *      `scheduleOverrides`), manual goal outcomes (`goalEntries`) and demo-data
 *      identification (`seedBatches`, `seedRecords`), plus richer metadata.
 * v3 — adds health import batches (`healthImportBatches`) and the reminder
 *      delivery ledger (`reminderDeliveries`); health metric rows now carry
 *      fingerprints, intervals, sleep stages and batch links.
 * v4 — adds the universal-OS foundation tables: tasks & projects (`projects`,
 *      `tasks`), finance (`financeAccounts`, `bills`, `financeTransactions`,
 *      `savingsGoals`) and the life-admin inbox (`inboxItems`).
 * v5 — adds per-category budgets (`budgets`) and CSV import audit records
 *      (`financeImportBatches`); transactions now carry `transferGroupId` /
 *      `importBatchId`, accounts a `lowBalanceThreshold`, and schedule items
 *      and inbox items an optional `taskId` link. Tasks and projects moved
 *      ahead of schedule items in restore order for that link.
 * v6 — adds documents & renewals (`documents`) and task tags (`taskTags`,
 *      the join onto the existing `tags` vocabulary); budgets now carry
 *      `period` (monthly | weekly) and `alertThresholdPercent`, and import
 *      batches the undo stamp (`undoneAt`, `undoneCount`, `keptCount`).
 * v7 — adds the Health module's non-numeric records (`healthRecords`: ECGs,
 *      medications, clinical records, workout-route metadata). Health import
 *      batches now also carry their own undo stamp, run timings
 *      (`startedAt`, `finishedAt`, `durationMs`), per-kind counts and the
 *      parser's notes; health metric rows may carry any of the metric types
 *      the Apple Health importer added.
 * v8 — health import batches carry the smart-merge accounting
 *      (`protectedRows`: readings a re-import deliberately left alone because
 *      the user had edited them) and `formatVersion`, which says **which
 *      version of the importer wrote the batch**. No new tables.
 * v9 — adds the persisted CSV category mappings (`financeCategoryRules`):
 *      "when an import's category cell says X, import it as Y". Small, but a
 *      restore that dropped them would silently re-corrupt the next CSV
 *      import's categories — which is why they are backed up at all.
 * v10 — adds transfer reconciliation and credit-card depth: dismissed
 *      transfer suggestions (`transferDismissals` — pairs the user said NO to
 *      must stay said-no-to after a restore), dismissed track-as-bill
 *      suggestions (`billSuggestionDismissals`), the `preTransferCategory`
 *      column on transactions (what unlinking a linked transfer restores),
 *      `creditLimit`/`statementDueDay` on accounts, and `rollover` on
 *      budgets.
 * v11 — money as integer cents: every money field gains a `*Cents` sibling
 *      column (`amountCents`, `openingBalanceCents`, …) that the app reads;
 *      the float columns stay dual-written until a later cleanup migration.
 *      A v10-or-older file (floats only) restores by deriving the cents on
 *      import; a v11 file carries both.
 * v12 — goal milestones (`goalMilestones`, remapped under their goal) and the
 *      habit pause window (`pausedFrom`/`pausedUntil` riding the existing
 *      habits table). An older file simply has neither.
 * v13 — `Goal.dayType` (all | training | rest) riding the existing goals
 *      table, for targets that vary between training and rest days, and
 *      `WorkoutSet.supersetGroup` riding the existing workoutSets table so
 *      superset grouping survives without the template, plus the new
 *      `dayTypeOverrides` table (the manual training/rest answer per day).
 *      Bumped because an older app's restore would silently drop the
 *      columns and the table alike.
 * v14 — the `anomalyPreferences` table (per-category mute + dismissal count
 *      for anomaly nudges). Bumped for the same reason as v13: an older
 *      app's restore would silently drop the table.
 * v15 — the `automationRules` table (the rules engine's definitions). Rules
 *      restore DISABLED with their review cleared — a rule must be dry-run
 *      against the destination account's data before it may run there.
 *      Execution logs are deliberately not exported: they reference record
 *      ids that do not survive remapping, and they are an operational audit
 *      trail, not user data.
 *
 * A v1–v12 file restores into a v13 app unchanged: the missing tables simply
 * have no rows, the new columns take their defaults (a v7 health batch arrives
 * with `protectedRows = 0` and `formatVersion = 1` — which is exactly true of
 * it, because the importer that wrote it protected nothing and was version 1),
 * `npm run db:migrate` backfills an every-day schedule for anything that
 * arrives without one, and metric rows that arrive without a fingerprint get
 * one from the same migration — which is how those records behaved when the
 * older backup was taken.
 *
 * A v12/v13 file restored by an older app loses only the new parts, which is
 * why the version was bumped rather than left alone: `inspectBackup` refuses a
 * file newer than the app reading it, and that refusal is the honest answer.
 *
 * SOFT-DELETED ROWS ARE NOT EXPORTED. The export reads through the guarded
 * client (src/lib/soft-delete.ts), so anything sitting in Settings → Trash is
 * simply absent from the file — a backup captures your data, not your trash
 * can. No format change was needed for this, so the version stays. Restoring
 * a backup also clears the Trash for the restored tables first: a trashed row
 * still holds its unique keys (import keys, budget categories, journal
 * dates…) and would otherwise block the very rows being restored.
 */
export const BACKUP_VERSION = 15;

export interface BackupMetadata {
  /** Schema version of the backup format itself. */
  version: number;
  /** The app version that produced the file. */
  appVersion: string;
  exportedAt: string;
  /** The user's timezone at export time — day keys are meaningless without it. */
  timezone: string;
  /** Row count per table, so an import can show a summary before writing. */
  recordCounts: Record<string, number>;
  /** Cheap integrity check over the serialised payload. */
  checksum: string;
}

export interface BackupFile {
  version: number;
  exportedAt: string;
  app: "personal-os";
  meta?: BackupMetadata;
  data: Record<string, unknown[]>;
}

/**
 * Every table a full backup carries, in restore order — parents before the rows
 * that reference them. Export and import both read this list, so adding a table
 * in one place cannot leave the other behind.
 */
export const BACKUP_TABLES = [
  "tags",
  "foodItems",
  "scheduleTemplates",
  "habits",
  "workoutTemplates",
  "workouts",
  "workoutSets",
  // Tasks precede schedule items: a planner block can link back to the task
  // it was created from, and the task row must exist first.
  "projects",
  "tasks",
  "taskTags",
  "scheduleItems",
  "scheduleItemTags",
  "habitLogs",
  "meals",
  "mealEntries",
  "mealTemplates",
  "mealTemplateItems",
  // After foods: a recipe IS a food row plus its ingredient rows.
  "recipes",
  "recipeIngredients",
  "plannedMeals",
  "groceryLists",
  "groceryItems",
  "healthImportBatches",
  "healthMetrics",
  "healthRecords",
  "goals",
  "goalEntries",
  "goalMilestones",
  "dayTypeOverrides",
  "anomalyPreferences",
  "automationRules",
  "scheduleRules",
  "scheduleRuleDays",
  "scheduleOverrides",
  "journalEntries",
  "reminders",
  "reminderDeliveries",
  "favorites",
  "financeAccounts",
  "financeImportBatches",
  "bills",
  "financeTransactions",
  "transferDismissals",
  "savingsGoals",
  "budgets",
  "financeCategoryRules",
  "billSuggestionDismissals",
  "inboxItems",
  "documents",
  "seedBatches",
  "seedRecords",
] as const;

export type BackupTable = (typeof BACKUP_TABLES)[number];

/**
 * A non-cryptographic checksum. It exists to catch truncated or mangled files,
 * not to resist tampering — this is a local backup of your own data.
 */
export function checksumOf(value: string): string {
  let hash = 5381;
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) + hash + value.charCodeAt(index)) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export interface BackupCompatibility {
  ok: boolean;
  /** Blocking problem, if any. */
  error: string | null;
  /** Non-blocking notes the user should see before importing. */
  warnings: string[];
  counts: Record<string, number>;
  total: number;
}

/**
 * Validate a candidate backup before anything is written.
 *
 * Deliberately strict about shape and lenient about age: an older file is
 * importable and says so, a newer one is refused because this app cannot know
 * what its tables mean.
 */
export function inspectBackup(payload: unknown): BackupCompatibility {
  const empty = { counts: {}, total: 0, warnings: [] as string[] };

  if (!payload || typeof payload !== "object") {
    return { ok: false, error: "That file is not valid JSON.", ...empty };
  }
  const file = payload as Partial<BackupFile>;
  if (file.app !== "personal-os") {
    return { ok: false, error: "That doesn't look like a Personal OS backup file.", ...empty };
  }
  if (typeof file.version !== "number") {
    return { ok: false, error: "The backup file has no version.", ...empty };
  }
  if (file.version > BACKUP_VERSION) {
    return {
      ok: false,
      error: `This backup was written by a newer version of the app (format ${file.version}, this app reads up to ${BACKUP_VERSION}). Update the app first — importing it could drop data it does not understand.`,
      ...empty,
    };
  }
  if (!file.data || typeof file.data !== "object") {
    return { ok: false, error: "The backup file has no data.", ...empty };
  }

  const warnings: string[] = [];
  const counts: Record<string, number> = {};
  let total = 0;

  for (const table of BACKUP_TABLES) {
    const rows = file.data[table];
    const count = Array.isArray(rows) ? rows.length : 0;
    counts[table] = count;
    total += count;
  }

  const unknown = Object.keys(file.data).filter(
    (key) => !(BACKUP_TABLES as readonly string[]).includes(key) && key !== "users",
  );
  if (unknown.length > 0) {
    warnings.push(`${unknown.length} unrecognised table(s) will be ignored: ${unknown.join(", ")}.`);
  }

  if (file.version < BACKUP_VERSION) {
    warnings.push(
      `This backup uses format v${file.version}; the app now writes v${BACKUP_VERSION}. It will import, and anything without a schedule will be given an every-day schedule — which is how it behaved when the backup was taken.`,
    );
  }

  if (file.meta?.checksum) {
    const recomputed = checksumOf(JSON.stringify(file.data));
    if (recomputed !== file.meta.checksum) {
      warnings.push("The checksum does not match — the file may have been edited or truncated.");
    }
  }

  if (total === 0) {
    warnings.push("The backup contains no records.");
  }

  return { ok: true, error: null, warnings, counts, total };
}

export type CsvTable =
  | "schedule"
  | "habits"
  | "nutrition"
  | "workouts"
  | "health"
  | "goals";
