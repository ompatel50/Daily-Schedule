"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Barcode,
  Camera,
  CameraOff,
  Check,
  CloudOff,
  Loader2,
  PackageCheck,
  Plus,
  RefreshCw,
  ShoppingCart,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { toast } from "sonner";

import { EmptyState } from "@/components/shared/empty-state";
import { toastMovedToTrash } from "@/components/shared/trash-toast";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SwipeRow } from "@/components/ui/swipe-row";
import { BARCODE_PATTERN, cameraIdleMessage, useBarcodeCamera } from "@/components/nutrition/use-barcode-camera";
import {
  clearSentOps,
  overlayOutbox,
  queueOp,
  readOutbox,
  writeGroceryCache,
} from "@/lib/grocery-offline";
import { groupByAisle, type GroceryOp } from "@/lib/logic/grocery";
import { cn } from "@/lib/utils";
import {
  addManualGroceryItem,
  applyGroceryOps,
  checkOffByBarcode,
  deleteGroceryList,
  deleteManualGroceryItem,
  generateGroceryList,
  regenerateGroceryList,
} from "@/server/actions/grocery";
import type { GroceryItemView, GroceryListView } from "@/server/nutrition/plan-queries";

type Field = "checked" | "haveIt";

/**
 * The grocery list in the shop: big tick targets grouped by aisle, swipe
 * right to tick, swipe left for "already have it". Every tick is written to
 * the device first (so a dead zone in the shop loses nothing) and sent when
 * there is a connection; the queued ones flush on reconnect.
 */
export function GroceryView({
  lists,
  defaultFrom,
  defaultTo,
  initialListId,
}: {
  lists: GroceryListView[];
  defaultFrom: string;
  defaultTo: string;
  initialListId?: string | null;
}) {
  const router = useRouter();
  const [selectedId, setSelectedId] = React.useState<string | null>(initialListId ?? lists[0]?.id ?? null);
  const [online, setOnline] = React.useState(true);
  const [outbox, setOutbox] = React.useState<GroceryOp[]>([]);
  const [local, setLocal] = React.useState<Record<string, Partial<Record<Field, boolean>>>>({});
  const [pending, startTransition] = React.useTransition();
  const [scanOpen, setScanOpen] = React.useState(false);
  const flushing = React.useRef(false);

  const list = lists.find((entry) => entry.id === selectedId) ?? lists[0] ?? null;

  // Lists from the server replace local overrides (they include our sends).
  const [seenLists, setSeenLists] = React.useState(lists);
  if (seenLists !== lists) {
    setSeenLists(lists);
    setLocal({});
  }

  // The offline page renders this snapshot.
  React.useEffect(() => {
    writeGroceryCache({
      lists: lists.map((entry) => ({
        id: entry.id,
        name: entry.name,
        items: overlayOutbox(entry.items, readOutbox()).map((item) => ({
          id: item.id,
          name: item.name,
          quantityLabel: item.quantityLabel,
          categoryLabel: item.aisle,
          checked: item.checked,
          haveIt: item.haveIt,
          updatedAt: item.updatedAt,
        })),
      })),
    });
  }, [lists]);

  const flush = React.useCallback(async () => {
    const ops = readOutbox();
    setOutbox(ops);
    if (ops.length === 0 || flushing.current || !navigator.onLine) return;
    flushing.current = true;
    try {
      const result = await applyGroceryOps(ops);
      if (result.ok) {
        clearSentOps(ops);
        setOutbox(readOutbox());
        if (result.data.applied > 0) router.refresh();
      }
    } catch {
      // Still offline in practice; the ops stay queued.
    } finally {
      flushing.current = false;
    }
  }, [router]);

  React.useEffect(() => {
    const update = () => {
      setOnline(navigator.onLine);
      if (navigator.onLine) void flush();
    };
    update();
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, [flush]);

  const setFlag = (item: GroceryItemView, field: Field, value: boolean) => {
    setLocal((current) => ({ ...current, [item.id]: { ...current[item.id], [field]: value } }));
    const op: GroceryOp = { listId: item.listId, itemId: item.id, field, value, at: new Date().toISOString() };
    queueOp(op);
    setOutbox(readOutbox());
    void flush();
  };

  const items = React.useMemo(() => {
    if (!list) return [];
    return overlayOutbox(list.items, outbox).map((item) => ({ ...item, ...local[item.id] }));
  }, [list, outbox, local]);

  const toBuy = items.filter((item) => !item.haveIt);
  const haveIt = items.filter((item) => item.haveIt);
  const done = toBuy.filter((item) => item.checked).length;
  const aisles = groupByAisle(toBuy);
  const queued = list ? outbox.filter((op) => op.listId === list.id).length : 0;

  const run = (work: () => Promise<{ ok: boolean; error?: string }>, success?: string) =>
    startTransition(async () => {
      const result = await work();
      if (!result.ok) toast.error(result.error ?? "Something went wrong");
      else {
        if (success) toast.success(success);
        router.refresh();
      }
    });

  return (
    <div className="space-y-4">
      {!online && (
        <div className="flex items-start gap-2 rounded-lg border bg-muted/40 px-3 py-2.5 text-sm" role="status">
          <CloudOff className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          <span>You&apos;re offline. Ticks are saved on this phone and sync when you&apos;re back.</span>
        </div>
      )}

      <GenerateForm defaultFrom={defaultFrom} defaultTo={defaultTo} onMade={(id) => setSelectedId(id)} />

      {lists.length === 0 || !list ? (
        <EmptyState
          icon={ShoppingCart}
          title="No grocery list yet"
          description="Plan a few meals, then make a list for those days. Recipes are split into their ingredients and the amounts are added up for you."
          action={
            <Button asChild variant="outline">
              <Link href="/nutrition/plan">Open the meal plan</Link>
            </Button>
          }
        />
      ) : (
        <section aria-labelledby="grocery-list-title" className="space-y-3">
          {lists.length > 1 && (
            <div className="-mx-1 flex flex-wrap gap-1.5 px-1" role="tablist" aria-label="Grocery lists">
              {lists.map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  role="tab"
                  aria-selected={entry.id === list.id}
                  onClick={() => setSelectedId(entry.id)}
                  className={cn(
                    "min-h-11 rounded-full border px-3 text-sm",
                    entry.id === list.id ? "border-primary bg-primary text-primary-foreground" : "bg-card",
                  )}
                >
                  {entry.name}
                </button>
              ))}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <h3 id="grocery-list-title" className="truncate text-lg font-semibold">
                {list.name}
              </h3>
              <p className="tabular text-sm text-muted-foreground" aria-live="polite">
                {done} of {toBuy.length} in the basket
                {haveIt.length > 0 ? ` · ${haveIt.length} already at home` : ""}
                {queued > 0 ? ` · ${queued} waiting to sync` : ""}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => setScanOpen(true)}>
                <Barcode /> Scan
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={pending || !online}
                onClick={() => run(() => regenerateGroceryList(list.id), "Updated from the plan")}
              >
                <RefreshCw className={cn(pending && "animate-spin")} /> Update
              </Button>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Delete this list"
                disabled={pending || !online}
                onClick={() =>
                  startTransition(async () => {
                    const result = await deleteGroceryList(list.id);
                    if (!result.ok) return void toast.error(result.error);
                    setSelectedId(null);
                    toastMovedToTrash("List moved to Trash", "GroceryList", list.id, () => router.refresh());
                    router.refresh();
                  })
                }
              >
                <Trash2 />
              </Button>
            </div>
          </div>

          {toBuy.length === 0 ? (
            <p className="rounded-lg border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
              {items.length === 0
                ? "Nothing planned in this range yet. Add meals to the plan, then tap Update — or add items below."
                : "Everything on this list is already at home."}
            </p>
          ) : (
            aisles.map((group) => (
              <div key={group.aisle}>
                <p className="section-title mb-1.5">{group.aisle}</p>
                <ul className="space-y-1.5">
                  {group.items.map((item) => (
                    <li key={item.id}>
                      <GroceryRow
                        item={item}
                        onToggle={(field, value) => setFlag(item, field, value)}
                        onRemove={
                          item.manual
                            ? () => run(() => deleteManualGroceryItem(item.id))
                            : undefined
                        }
                      />
                    </li>
                  ))}
                </ul>
              </div>
            ))
          )}

          <ManualItemForm listId={list.id} disabled={!online} onAdded={() => router.refresh()} />

          {haveIt.length > 0 && (
            <details className="rounded-lg border px-3 py-2">
              <summary className="min-h-11 cursor-pointer py-2 text-sm font-medium">
                Already at home ({haveIt.length})
              </summary>
              <ul className="mt-1 space-y-1">
                {haveIt.map((item) => (
                  <li key={item.id} className="flex items-center gap-2 text-sm">
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">
                      {item.name} <span className="tabular">{item.quantityLabel}</span>
                    </span>
                    <Button size="sm" variant="ghost" onClick={() => setFlag(item, "haveIt", false)}>
                      <Undo2 /> Need it
                    </Button>
                  </li>
                ))}
              </ul>
            </details>
          )}

          {scanOpen && (
            <ScanCheckOffDialog
              listId={list.id}
              onClose={() => setScanOpen(false)}
              onChecked={() => router.refresh()}
            />
          )}
        </section>
      )}
    </div>
  );
}

function GroceryRow({
  item,
  onToggle,
  onRemove,
}: {
  item: GroceryItemView;
  onToggle: (field: Field, value: boolean) => void;
  onRemove?: () => void;
}) {
  return (
    <SwipeRow
      className="border"
      leading={{
        label: item.checked ? "Not yet" : "Got it",
        icon: Check,
        className: "bg-emerald-600",
        onTrigger: () => onToggle("checked", !item.checked),
      }}
      trailing={{
        label: "Have it",
        icon: PackageCheck,
        className: "bg-sky-700",
        onTrigger: () => onToggle("haveIt", true),
      }}
    >
      <div className="flex items-center gap-1 pr-1">
        <label className="flex min-h-12 min-w-0 flex-1 cursor-pointer items-center gap-3 px-3 py-2">
          <input
            type="checkbox"
            className="h-5 w-5 shrink-0 accent-[hsl(var(--primary))]"
            checked={item.checked}
            onChange={(event) => onToggle("checked", event.target.checked)}
            aria-label={`Got ${item.name}`}
          />
          <span className="min-w-0 flex-1">
            <span className={cn("block truncate text-[15px]", item.checked && "text-muted-foreground line-through")}>
              {item.name}
            </span>
            {item.forMeals && (
              <span className="block truncate text-xs text-muted-foreground">for {item.forMeals}</span>
            )}
          </span>
          {item.quantityLabel && (
            <span className="tabular shrink-0 text-sm text-muted-foreground">{item.quantityLabel}</span>
          )}
        </label>
        <Button
          size="icon-sm"
          variant="ghost"
          className="touch-target shrink-0"
          aria-label={`Already have ${item.name}`}
          title="Already have it"
          onClick={() => onToggle("haveIt", true)}
        >
          <PackageCheck />
        </Button>
        {onRemove && (
          <Button
            size="icon-sm"
            variant="ghost"
            className="touch-target shrink-0"
            aria-label={`Remove ${item.name}`}
            onClick={onRemove}
          >
            <X />
          </Button>
        )}
      </div>
    </SwipeRow>
  );
}

function GenerateForm({
  defaultFrom,
  defaultTo,
  onMade,
}: {
  defaultFrom: string;
  defaultTo: string;
  onMade: (id: string) => void;
}) {
  const router = useRouter();
  const [from, setFrom] = React.useState(defaultFrom);
  const [to, setTo] = React.useState(defaultTo);
  const [pending, startTransition] = React.useTransition();

  return (
    <form
      className="flex flex-wrap items-end gap-2 rounded-xl border bg-card p-3"
      onSubmit={(event) => {
        event.preventDefault();
        startTransition(async () => {
          const result = await generateGroceryList({ fromDate: from, toDate: to });
          if (!result.ok) return void toast.error(result.error);
          toast.success(result.data.items === 0 ? "List made — nothing planned in that range yet" : `List made: ${result.data.items} items`);
          onMade(result.data.id);
          router.refresh();
        });
      }}
    >
      <div className="min-w-0 flex-1 basis-32 space-y-1">
        <Label htmlFor="grocery-from">From</Label>
        <Input id="grocery-from" type="date" value={from} onChange={(event) => setFrom(event.target.value)} required />
      </div>
      <div className="min-w-0 flex-1 basis-32 space-y-1">
        <Label htmlFor="grocery-to">To</Label>
        <Input id="grocery-to" type="date" value={to} min={from} onChange={(event) => setTo(event.target.value)} required />
      </div>
      <Button type="submit" disabled={pending} className="basis-full sm:basis-auto">
        {pending ? <Loader2 className="animate-spin" /> : <ShoppingCart />} Make list
      </Button>
    </form>
  );
}

function ManualItemForm({ listId, disabled, onAdded }: { listId: string; disabled: boolean; onAdded: () => void }) {
  const [name, setName] = React.useState("");
  const [quantity, setQuantity] = React.useState("");
  const [pending, startTransition] = React.useTransition();
  return (
    <form
      className="flex flex-wrap gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!name.trim()) return;
        startTransition(async () => {
          const result = await addManualGroceryItem({ listId, name, quantityLabel: quantity || undefined });
          if (!result.ok) return void toast.error(result.error);
          setName("");
          setQuantity("");
          onAdded();
        });
      }}
    >
      <Input
        value={name}
        onChange={(event) => setName(event.target.value)}
        placeholder="Add an item — paper towels, coffee…"
        aria-label="Item name"
        enterKeyHint="done"
        autoCapitalize="sentences"
        className="min-w-0 flex-[3_1_10rem]"
        maxLength={120}
      />
      <Input
        value={quantity}
        onChange={(event) => setQuantity(event.target.value)}
        placeholder="Qty"
        aria-label="Quantity"
        enterKeyHint="done"
        className="min-w-0 flex-[1_1_4rem]"
        maxLength={40}
      />
      <Button type="submit" variant="secondary" disabled={pending || disabled || !name.trim()}>
        <Plus /> Add
      </Button>
    </form>
  );
}

function ScanCheckOffDialog({
  listId,
  onClose,
  onChecked,
}: {
  listId: string;
  onClose: () => void;
  onChecked: () => void;
}) {
  const [manual, setManual] = React.useState("");
  const [message, setMessage] = React.useState<{ tone: "ok" | "miss"; text: string } | null>(null);
  const [looking, startLookup] = React.useTransition();
  const lastCode = React.useRef<string | null>(null);

  const check = React.useCallback(
    (code: string) => {
      startLookup(async () => {
        const result = await checkOffByBarcode(listId, code);
        if (result.ok) {
          setMessage({
            tone: "ok",
            text: result.data.alreadyChecked ? `${result.data.name} was already ticked` : `Ticked off ${result.data.name}`,
          });
          onChecked();
        } else {
          setMessage({ tone: "miss", text: result.error });
        }
      });
    },
    [listId, onChecked],
  );

  const onScanned = React.useCallback(
    (code: string) => {
      // Keep scanning for the next product; ignore the same code twice in a row.
      if (lastCode.current === code) return;
      lastCode.current = code;
      setManual(code);
      check(code);
    },
    [check],
  );
  const { videoRef, phase, cameraSupported, start, stop, cameraOn } = useBarcodeCamera(onScanned);

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) {
          stop();
          onClose();
        }
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Scan to tick off</DialogTitle>
          <DialogDescription>
            Scan a product as it goes in the basket. Only lines that came from a food with a barcode can match.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {cameraSupported && (
            <div className="space-y-2">
              <div className="relative overflow-hidden rounded-lg border bg-muted/40">
                <video ref={videoRef} muted playsInline className={cn("aspect-video w-full object-cover", !cameraOn && "hidden")} />
                {!cameraOn && (
                  <div className="flex aspect-video w-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
                    {cameraIdleMessage(phase)}
                  </div>
                )}
              </div>
              <Button type="button" variant={cameraOn ? "outline" : "default"} className="w-full" onClick={() => (cameraOn ? stop() : void start())}>
                {cameraOn ? <CameraOff /> : <Camera />} {cameraOn ? "Stop camera" : "Start camera"}
              </Button>
            </div>
          )}
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (BARCODE_PATTERN.test(manual)) {
                lastCode.current = manual;
                check(manual);
              }
            }}
          >
            <Input
              value={manual}
              onChange={(event) => setManual(event.target.value.replace(/\D/g, ""))}
              inputMode="numeric"
              enterKeyHint="go"
              placeholder="Or type the digits"
              aria-label="Barcode digits"
              className="min-w-0 flex-1"
              maxLength={14}
            />
            <Button type="submit" disabled={looking || !BARCODE_PATTERN.test(manual)}>
              {looking ? <Loader2 className="animate-spin" /> : <Check />} Tick
            </Button>
          </form>
          {message && (
            <p
              role="status"
              className={cn(
                "rounded-lg px-3 py-2 text-sm",
                message.tone === "ok" ? "bg-emerald-500/10 text-foreground" : "bg-muted text-foreground",
              )}
            >
              {message.text}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
