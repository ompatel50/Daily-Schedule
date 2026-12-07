"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { FileUp, Loader2, Upload, X } from "lucide-react";
import { toast } from "sonner";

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
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type { AccountView } from "@/components/finance/account-dialog";
import { formatDay } from "@/lib/date";
import {
  FINANCE_CATEGORIES,
  FINANCE_CATEGORY_META,
  type FinanceCategory,
} from "@/lib/enums";
import { formatCents } from "@/lib/logic/money";
import { FINANCE_CSV_FIELDS, type FinanceCsvField } from "@/lib/logic/finance-import";
import { cn, pluralize } from "@/lib/utils";
import {
  commitFinanceCsvImport,
  deleteFinanceCategoryRule,
  previewFinanceCsvImport,
  saveFinanceCategoryRule,
  type FinanceImportPreview,
  type FinanceImportReport,
} from "@/server/actions/finance-import";

/** ~1 MB — matches the parser's own bound, checked before reading the file. */
const MAX_FILE_BYTES = 1_100_000;

const FIELD_LABELS: Record<FinanceCsvField, string> = {
  date: "Date",
  amount: "Amount",
  debit: "Debit",
  credit: "Credit",
  type: "Type",
  payee: "Description",
  category: "Category",
  notes: "Notes",
  currency: "Currency",
  account: "Account (ignored)",
};

/** Compact category picker for the quick-map rows. */
function CategoryPicker({
  value,
  placeholder,
  ariaLabel,
  onPick,
}: {
  value: string | undefined;
  placeholder: string;
  ariaLabel: string;
  onPick: (category: string) => void;
}) {
  return (
    <Select value={value ?? ""} onValueChange={onPick}>
      <SelectTrigger className="h-8 w-44 text-xs" aria-label={ariaLabel}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {FINANCE_CATEGORIES.map((category) => (
          <SelectItem key={category} value={category}>
            {FINANCE_CATEGORY_META[category].label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * CSV import: pick a file, see exactly what would happen, then commit.
 * Nothing is written until "Import" — and re-importing the same file later
 * skips every row it already created.
 */
export function ImportCsvDialog({
  open,
  onOpenChange,
  accounts,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Unarchived accounts to import into. */
  accounts: AccountView[];
}) {
  const router = useRouter();
  const fileRef = React.useRef<HTMLInputElement>(null);
  const [pending, startTransition] = React.useTransition();

  const [accountId, setAccountId] = React.useState("");
  const [fileName, setFileName] = React.useState<string | null>(null);
  const [content, setContent] = React.useState<string | null>(null);
  const [dayFirst, setDayFirst] = React.useState(false);
  const [preview, setPreview] = React.useState<FinanceImportPreview | null>(null);
  const [report, setReport] = React.useState<FinanceImportReport | null>(null);

  // Reset ONLY when the dialog opens. `accounts` deliberately stays out of
  // the dependencies: router.refresh() hands the open dialog a fresh array
  // identity (right after an import commits, for instance), and resetting on
  // that wiped the just-shown report and the chosen file out from under the
  // user. The ref keeps the reset reading current data without re-arming it.
  const accountsRef = React.useRef(accounts);
  accountsRef.current = accounts;
  React.useEffect(() => {
    if (!open) return;
    setAccountId(accountsRef.current[0]?.id ?? "");
    setFileName(null);
    setContent(null);
    setDayFirst(false);
    setPreview(null);
    setReport(null);
  }, [open]);

  const requestPreview = React.useCallback(
    (args: { accountId: string; fileName: string; content: string; dayFirst: boolean }) => {
      startTransition(async () => {
        const result = await previewFinanceCsvImport({
          accountId: args.accountId,
          fileName: args.fileName,
          content: args.content,
          // Only force an order when the user flipped the switch; otherwise
          // let the parser auto-detect (and report ambiguity).
          dateOrder: args.dayFirst ? "dmy" : undefined,
        });
        if (result.ok) {
          setPreview(result.data);
        } else {
          setPreview(null);
          toast.error(result.error);
        }
      });
    },
    [],
  );

  async function pickFile(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      toast.error("That file is over 1 MB — split it and import the parts.");
      return;
    }
    const text = await file.text();
    setFileName(file.name);
    setContent(text);
    setReport(null);
    if (accountId) requestPreview({ accountId, fileName: file.name, content: text, dayFirst });
  }

  function changeAccount(next: string) {
    setAccountId(next);
    setReport(null);
    if (content && fileName) {
      requestPreview({ accountId: next, fileName, content, dayFirst });
    }
  }

  function changeDayFirst(next: boolean) {
    setDayFirst(next);
    setReport(null);
    if (content && fileName && accountId) {
      requestPreview({ accountId, fileName, content, dayFirst: next });
    }
  }

  /** Re-parse with the current inputs — after a category mapping changes. */
  const refreshPreview = React.useCallback(() => {
    if (content && fileName && accountId) {
      requestPreview({ accountId, fileName, content, dayFirst });
    }
  }, [accountId, content, dayFirst, fileName, requestPreview]);

  function mapCategoryValue(value: string, category: string) {
    startTransition(async () => {
      const result = await saveFinanceCategoryRule({ value, category });
      if (result.ok) {
        toast.success(
          `"${value}" now imports as ${FINANCE_CATEGORY_META[category as FinanceCategory]?.label ?? category}`,
        );
        refreshPreview();
      } else {
        toast.error(result.error);
      }
    });
  }

  function unmapCategoryValue(value: string) {
    startTransition(async () => {
      const result = await deleteFinanceCategoryRule(value);
      if (result.ok) {
        refreshPreview();
      } else {
        toast.error(result.error);
      }
    });
  }

  function commit() {
    if (!content || !fileName || !accountId) return;
    startTransition(async () => {
      const result = await commitFinanceCsvImport({
        accountId,
        fileName,
        content,
        dateOrder: dayFirst ? "dmy" : undefined,
      });
      if (result.ok) {
        setReport(result.data);
        toast.success(
          `Imported ${result.data.createdCount} ${pluralize(result.data.createdCount, "transaction")} into ${result.data.accountName}`,
        );
        router.refresh();
      } else {
        toast.error(result.error);
      }
    });
  }

  const mappedFields = preview
    ? FINANCE_CSV_FIELDS.filter((field) => preview.mapping.headers[field] !== undefined)
    : [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Import transactions from CSV</DialogTitle>
          <DialogDescription>
            Nothing is written until you confirm — and importing the same file twice never
            duplicates a row.{" "}
            <a
              href="/finance-import-template.csv"
              download
              className="font-medium text-foreground underline-offset-2 hover:underline"
            >
              Download the template
            </a>
            .
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="import-account">Into account</Label>
              <Select value={accountId} onValueChange={changeAccount}>
                <SelectTrigger id="import-account">
                  <SelectValue placeholder="Pick an account" />
                </SelectTrigger>
                <SelectContent>
                  {accounts.map((account) => (
                    <SelectItem key={account.id} value={account.id}>
                      {account.name} · {account.currency}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="import-file">CSV file</Label>
              <input
                ref={fileRef}
                id="import-file"
                type="file"
                accept=".csv,text/csv"
                className="sr-only"
                onChange={(event) => void pickFile(event.target.files?.[0])}
              />
              <Button
                type="button"
                variant="outline"
                className="w-full justify-start font-normal"
                onClick={() => fileRef.current?.click()}
              >
                <FileUp />
                <span className="truncate">{fileName ?? "Choose a file…"}</span>
              </Button>
            </div>
          </div>

          {preview && !report && (
            <>
              <div className="space-y-2 rounded-lg border p-3">
                <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  Detected columns
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {mappedFields.map((field) => (
                    <Badge key={field} variant="outline" className="text-[10px]">
                      {FIELD_LABELS[field]}: {preview.mapping.headers[field]}
                    </Badge>
                  ))}
                  {preview.mapping.unmapped.length > 0 && (
                    <Badge variant="muted" className="text-[10px]">
                      {preview.mapping.unmapped.length} ignored:{" "}
                      {preview.mapping.unmapped.slice(0, 4).join(", ")}
                      {preview.mapping.unmapped.length > 4 ? "…" : ""}
                    </Badge>
                  )}
                </div>

                {(preview.dateOrder !== "iso" || dayFirst) && (
                  <div className="flex items-center justify-between gap-3 pt-1">
                    <div>
                      <Label htmlFor="import-dayfirst" className="text-sm font-normal">
                        Dates are day-first (DD/MM/YYYY)
                      </Label>
                      {preview.dateOrderAmbiguous && (
                        <p className="text-xs text-amber-800 dark:text-amber-400">
                          The file&apos;s dates fit both readings — check the preview below.
                        </p>
                      )}
                    </div>
                    <Switch
                      id="import-dayfirst"
                      checked={dayFirst}
                      onCheckedChange={changeDayFirst}
                    />
                  </div>
                )}
              </div>

              <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                <span className="font-medium text-emerald-700 dark:text-emerald-400">
                  {preview.newCount} new
                </span>
                <span className={cn(preview.duplicateCount === 0 && "text-muted-foreground")}>
                  {preview.duplicateCount} already imported
                </span>
                <span
                  className={cn(
                    preview.invalidCount > 0
                      ? "font-medium text-red-700 dark:text-red-400"
                      : "text-muted-foreground",
                  )}
                >
                  {preview.invalidCount} invalid
                </span>
                <span className="text-muted-foreground">of {preview.rowCount} rows</span>
              </div>

              {preview.unmappedCategories.length > 0 && (
                <div className="space-y-2 rounded-lg border p-3">
                  <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    Unrecognised categories
                  </p>
                  <p className="text-xs text-muted-foreground">
                    These values from the file match none of the app&apos;s categories, so their
                    rows import as <span className="font-medium text-foreground">Other</span>.
                    Map a value once and every future import applies it automatically.
                  </p>
                  <ul className="space-y-1.5">
                    {preview.unmappedCategories.map((entry) => (
                      <li
                        key={entry.value}
                        className="flex flex-wrap items-center justify-between gap-2"
                      >
                        <span className="min-w-0 truncate text-sm">
                          {entry.value}{" "}
                          <span className="text-xs text-muted-foreground">
                            · {entry.count} {pluralize(entry.count, "row")}
                          </span>
                        </span>
                        <CategoryPicker
                          value={undefined}
                          placeholder="Map to…"
                          ariaLabel={`Map category "${entry.value}"`}
                          onPick={(category) => mapCategoryValue(entry.value, category)}
                        />
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {preview.appliedRules.length > 0 && (
                <div className="space-y-2 rounded-lg border p-3">
                  <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    Your saved category mappings
                  </p>
                  <ul className="space-y-1.5">
                    {preview.appliedRules.map((rule) => (
                      <li
                        key={rule.value}
                        className="flex flex-wrap items-center justify-between gap-2"
                      >
                        <span className="min-w-0 truncate text-sm">
                          {rule.value}{" "}
                          <span className="text-xs text-muted-foreground">
                            · {rule.count} {pluralize(rule.count, "row")}
                          </span>
                        </span>
                        <span className="flex items-center gap-1">
                          <CategoryPicker
                            value={rule.category}
                            placeholder="Category"
                            ariaLabel={`Category for "${rule.value}"`}
                            onPick={(category) => mapCategoryValue(rule.value, category)}
                          />
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-8"
                            aria-label={`Remove the mapping for "${rule.value}"`}
                            onClick={() => unmapCategoryValue(rule.value)}
                          >
                            <X />
                          </Button>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {preview.sample.length > 0 && (
                <div className="overflow-x-auto rounded-lg border">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                        <th className="px-3 py-1.5 font-medium">Date</th>
                        <th className="px-3 py-1.5 font-medium">Description</th>
                        <th className="px-3 py-1.5 font-medium">Category</th>
                        <th className="px-3 py-1.5 text-right font-medium">Amount</th>
                        <th className="px-3 py-1.5 font-medium" aria-label="Status" />
                      </tr>
                    </thead>
                    <tbody>
                      {preview.sample.map((row) => (
                        <tr key={row.line} className="border-b last:border-0">
                          <td className="whitespace-nowrap px-3 py-1.5">
                            {formatDay(row.date, "MMM d, yyyy")}
                          </td>
                          <td className="max-w-48 truncate px-3 py-1.5">
                            {row.payee ?? (
                              <span className="text-muted-foreground">—</span>
                            )}
                          </td>
                          <td className="px-3 py-1.5 text-muted-foreground">
                            <span className="inline-flex flex-wrap items-center gap-1">
                              {FINANCE_CATEGORY_META[row.category as FinanceCategory]?.label ??
                                row.category}
                              {row.bookkeeping && (
                                <Badge variant="outline" className="text-[10px]">
                                  balances only
                                </Badge>
                              )}
                            </span>
                          </td>
                          <td
                            className={cn(
                              "tabular whitespace-nowrap px-3 py-1.5 text-right",
                              row.amount > 0 && "text-emerald-700 dark:text-emerald-400",
                            )}
                          >
                            {row.amount > 0 ? "+" : ""}
                            {formatCents(row.amount, preview.accountCurrency)}
                          </td>
                          <td className="px-3 py-1.5">
                            {row.status === "duplicate" && (
                              <Badge variant="muted" className="text-[10px]">
                                skip
                              </Badge>
                            )}
                            {row.signConflict !== null && (
                              <Badge
                                variant="outline"
                                className="border-amber-500/40 text-[10px] text-amber-800 dark:text-amber-400"
                              >
                                type: {row.signConflict}
                              </Badge>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {preview.bookkeepingCount > 0 && (
                <div className="space-y-1 rounded-lg border p-3">
                  <p className="text-xs font-medium">
                    {preview.bookkeepingCount} {pluralize(preview.bookkeepingCount, "row")} will
                    import as bookkeeping (transfer / balance adjustment)
                  </p>
                  <p className="text-xs text-muted-foreground">
                    They change the account balance but stay out of income, spending and budgets —
                    a card payment or a transfer between your own accounts is not income.
                  </p>
                  <ul className="space-y-0.5 text-xs text-muted-foreground">
                    {preview.bookkeepingShown.map((row) => (
                      <li key={row.line}>
                        Row {row.line}: {formatDay(row.date, "MMM d")} ·{" "}
                        {row.payee ?? "(no description)"} · {row.amount > 0 ? "+" : ""}
                        {formatCents(row.amount, preview.accountCurrency)} ·{" "}
                        {FINANCE_CATEGORY_META[row.category as FinanceCategory]?.label ??
                          row.category}
                      </li>
                    ))}
                    {preview.bookkeepingCount > preview.bookkeepingShown.length && (
                      <li>
                        …and {preview.bookkeepingCount - preview.bookkeepingShown.length} more.
                      </li>
                    )}
                  </ul>
                </div>
              )}

              {preview.signConflictCount > 0 && (
                <div className="space-y-1 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3">
                  <p className="text-xs font-medium text-amber-800 dark:text-amber-400">
                    On {preview.signConflictCount}{" "}
                    {pluralize(preview.signConflictCount, "row")} the Type column disagrees with
                    the signed amount
                  </p>
                  <p className="text-xs text-muted-foreground">
                    The signed amount wins — nothing is rewritten. Check these rows after
                    importing if the file looks off.
                  </p>
                  <ul className="space-y-0.5 text-xs text-muted-foreground">
                    {preview.signConflictShown.map((row) => (
                      <li key={row.line}>
                        Row {row.line}: type &quot;{row.type}&quot; against{" "}
                        {row.amount > 0 ? "+" : ""}
                        {formatCents(row.amount, preview.accountCurrency)}
                      </li>
                    ))}
                    {preview.signConflictCount > preview.signConflictShown.length && (
                      <li>
                        …and {preview.signConflictCount - preview.signConflictShown.length} more.
                      </li>
                    )}
                  </ul>
                </div>
              )}

              {preview.invalidShown.length > 0 && (
                <div className="space-y-1 rounded-lg border border-red-500/30 bg-red-500/5 p-3">
                  <p className="text-xs font-medium text-red-700 dark:text-red-400">
                    {preview.invalidCount} {pluralize(preview.invalidCount, "row")} will be
                    rejected:
                  </p>
                  <ul className="space-y-0.5 text-xs text-muted-foreground">
                    {preview.invalidShown.map((problem) => (
                      <li key={`${problem.line}-${problem.message}`}>
                        Row {problem.line}: {problem.message}
                      </li>
                    ))}
                    {preview.invalidCount > preview.invalidShown.length && (
                      <li>…and {preview.invalidCount - preview.invalidShown.length} more.</li>
                    )}
                  </ul>
                </div>
              )}
            </>
          )}

          {report && (
            <div className="space-y-1 rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-4 text-sm">
              <p className="font-medium">Import complete</p>
              <p className="text-muted-foreground">
                {report.createdCount} created · {report.skippedCount} skipped as duplicates ·{" "}
                {report.rejectedCount} rejected. Balances and summaries are up to date.
              </p>
              {(report.transfersLinked > 0 || report.transferSuggestions > 0) && (
                <p className="text-muted-foreground">
                  {report.transfersLinked > 0 &&
                    `${report.transfersLinked} ${pluralize(report.transfersLinked, "transfer")} matched to another account and linked automatically. `}
                  {report.transferSuggestions > 0 &&
                    `${report.transferSuggestions} possible ${pluralize(report.transferSuggestions, "transfer")} waiting under Transfer suggestions.`}
                </p>
              )}
              {report.createdCount > 0 && (
                <p className="text-muted-foreground">
                  Changed your mind? Undo this import from{" "}
                  <span className="font-medium text-foreground">CSV imports</span> on this page —
                  it removes exactly the rows it created.
                </p>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 sm:justify-between">
          <span />
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {report ? "Done" : "Cancel"}
            </Button>
            {!report && (
              <Button
                type="button"
                onClick={commit}
                disabled={pending || !preview || preview.newCount === 0}
              >
                {pending ? <Loader2 className="animate-spin" /> : <Upload />}
                {preview
                  ? `Import ${preview.newCount} ${pluralize(preview.newCount, "row")}`
                  : "Import"}
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
