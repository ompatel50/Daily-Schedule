"use client";

import * as React from "react";
import {
  ArrowLeft,
  Barcode,
  Camera,
  CameraOff,
  ImagePlus,
  Loader2,
  PencilLine,
  RefreshCw,
  ScanLine,
  ScanText,
  Search,
  X,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { FoodReviewForm, type ReviewState } from "@/components/nutrition/food-review-form";
import { BARCODE_PATTERN, cameraIdleMessage, useBarcodeCamera } from "@/components/nutrition/use-barcode-camera";
import type { MealType } from "@/lib/enums";
import { compressImage, ImageDecodeError, MODEL_IMAGE, RECORD_IMAGE } from "@/lib/image-compress";
import {
  CAPTURE_SOURCES,
  draftFromNormalizedFood,
  emptyDraft,
  type CaptureSource,
  type DraftFlag,
  type FoodDraft,
} from "@/lib/logic/label-scan";
import { cn } from "@/lib/utils";
import { lookupBarcodeAction, type FoodResultView } from "@/server/actions/food-search";
import { useAddIntent } from "@/components/nutrition/use-add-intent";

/**
 * Quick Add Food: "Add by scan" — three ways in, one way out.
 *
 *   barcode ──► your foods → Open Food Facts → USDA ──┐  found
 *      │ not found                                      ├──► review ──► Save (food [+ log])
 *   label photo ──► /api/nutrition/extract ────────────┤
 *   by hand ────────────────────────────────────────────┘
 *
 * The review screen is mandatory on every path and Save is the only write.
 * A barcode miss drops straight into the label path with the code carried
 * along; a label that can't be read offers a retake or manual entry with
 * whatever was read. Photos are downscaled on the device before upload.
 */

type Step = "choose" | "barcode" | "label" | "review";

export function QuickAddFoodButton({ date, defaultMealType }: { date: string; defaultMealType: MealType }) {
  const [open, setOpen] = React.useState(false);
  // The "Scan food" home-screen shortcut lands on /nutrition?add=scan.
  useAddIntent("scan", () => setOpen(true));
  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        <ScanLine /> Add by scan
      </Button>
      {open && (
        <QuickAddFoodDialog
          date={date}
          defaultMealType={defaultMealType}
          onClose={() => setOpen(false)}
          onSaved={() => setOpen(false)}
        />
      )}
    </>
  );
}

function sourceForFood(food: FoodResultView, ownSource: string | null | undefined): CaptureSource {
  if (food.isCustom && ownSource && (CAPTURE_SOURCES as readonly string[]).includes(ownSource)) {
    return ownSource as CaptureSource;
  }
  if (food.provider === "usda") return "usda";
  if (food.provider === "off") return "open_food_facts";
  return "manual";
}

/** A result view → the normalised shape the draft builder takes. */
function draftFromView(food: FoodResultView): { draft: FoodDraft; flags: DraftFlag[] } {
  return draftFromNormalizedFood({
    provider: food.provider,
    externalId: food.externalId,
    name: food.name,
    description: food.description,
    brand: food.brand,
    barcode: food.barcode,
    kind: food.kind,
    source: food.sourceDetail,
    basis: food.basis as FoodDraft["basis"],
    servingSize: food.servingSize,
    servingUnit: food.servingUnit,
    servingLabel: food.servingLabel,
    servingOptions: food.servingOptions,
    gramsPerMl: food.gramsPerMl,
    nutrients: {
      calories: food.calories,
      protein: food.protein,
      carbs: food.carbs,
      fat: food.fat,
      fiber: food.fiber,
      sugar: food.sugar,
      sodium: food.sodium,
    },
    extraNutrients: food.extraNutrients,
    category: "other",
    isCustom: food.isCustom,
    cached: food.cached,
    isFavorite: food.isFavorite,
    completeness: food.completeness,
    retrievedAt: null,
    refreshedAt: null,
  });
}

export function QuickAddFoodDialog({
  date,
  defaultMealType,
  onClose,
  onSaved,
  initialStep = "choose",
  initialBarcode = "",
}: {
  date: string;
  defaultMealType: MealType;
  onClose: () => void;
  onSaved: () => void;
  initialStep?: Step;
  initialBarcode?: string;
}) {
  const [step, setStep] = React.useState<Step>(initialStep);
  const [barcode, setBarcode] = React.useState(initialBarcode);
  const [review, setReview] = React.useState<ReviewState | null>(null);
  /** Shown at the top of the label step (e.g. "barcode not found"). */
  const [labelIntro, setLabelIntro] = React.useState<string | null>(
    initialBarcode ? `No product with barcode ${initialBarcode} was found. Photograph its label instead.` : null,
  );
  const [previousStep, setPreviousStep] = React.useState<Step>("choose");

  const goReview = (state: ReviewState, from: Step) => {
    setPreviousStep(from);
    setReview(state);
    setStep("review");
  };

  const manual = (from: Step, partial?: Partial<ReviewState>) =>
    goReview(
      {
        draft: emptyDraft(barcode),
        extractionFlags: [],
        captureSource: "manual",
        labelScanId: null,
        photoUrl: null,
        editingId: null,
        note: null,
        ...partial,
      },
      from,
    );

  const titles: Record<Step, string> = {
    choose: "Add a food by scan",
    barcode: "Scan the barcode",
    label: "Photograph the label",
    review: "Review before saving",
  };
  const descriptions: Record<Step, string> = {
    choose: "Scan a barcode, photograph the nutrition label, or type it in. You'll review everything before it's saved.",
    barcode: "Decoded on this device — only the digits are looked up (your foods first, then Open Food Facts, then USDA).",
    label:
      "A photo of the Nutrition Facts panel (required) and, optionally, the front of the package. Photos are resized on your phone before upload.",
    review: "Check every value against the package. Nothing is saved until you tap Save.",
  };

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {step !== "choose" && step !== initialStep && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="-ml-2 h-8 w-8"
                aria-label="Back"
                onClick={() => setStep(step === "review" ? previousStep : "choose")}
              >
                <ArrowLeft />
              </Button>
            )}
            {titles[step]}
          </DialogTitle>
          <DialogDescription>{descriptions[step]}</DialogDescription>
        </DialogHeader>

        {step === "choose" && (
          <div className="grid gap-2 sm:grid-cols-3">
            <ChoiceButton icon={Barcode} title="Scan barcode" detail="UPC / EAN on the package" onClick={() => setStep("barcode")} />
            <ChoiceButton
              icon={ScanText}
              title="Photograph label"
              detail="Reads the Nutrition Facts panel"
              onClick={() => {
                setLabelIntro(null);
                setStep("label");
              }}
            />
            <ChoiceButton icon={PencilLine} title="Enter by hand" detail="Type the label in yourself" onClick={() => manual("choose")} />
          </div>
        )}

        {step === "barcode" && (
          <BarcodeStep
            code={barcode}
            onCode={setBarcode}
            onFound={(food, own) => {
              const { draft, flags } = draftFromView(food);
              goReview(
                {
                  draft: { ...draft, barcode: draft.barcode || barcode },
                  extractionFlags: flags,
                  captureSource: sourceForFood(food, own.captureSource),
                  labelScanId: food.isCustom ? own.labelScanId : null,
                  photoUrl: food.isCustom && own.labelScanId ? `/api/nutrition/label-photo/${own.labelScanId}` : null,
                  editingId: food.isCustom && food.id ? food.id : null,
                  note: food.isCustom
                    ? "This is a food you saved before. Saving updates it."
                    : `Found in ${food.sourceLabel}. Community and database records can be wrong — check them against the package.`,
                },
                "barcode",
              );
            }}
            onNotFound={(code) => {
              setBarcode(code);
              setLabelIntro(`No product with barcode ${code} was found. Photograph its label instead.`);
              setStep("label");
            }}
            onManual={() => manual("barcode")}
          />
        )}

        {step === "label" && (
          <LabelStep
            intro={labelIntro}
            barcode={barcode}
            onExtracted={(state) => goReview(state, "label")}
            onManual={(partial) => manual("label", partial)}
          />
        )}

        {step === "review" && review && (
          <FoodReviewForm
            key={`${review.labelScanId ?? ""}:${review.editingId ?? ""}:${review.captureSource}`}
            initial={review}
            date={date}
            defaultMealType={defaultMealType}
            onSaved={onSaved}
            onBack={() => setStep(previousStep)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function ChoiceButton({
  icon: Icon,
  title,
  detail,
  onClick,
}: {
  icon: typeof Barcode;
  title: string;
  detail: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex min-h-20 items-center gap-3 rounded-lg border p-3 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:flex-col sm:items-start"
    >
      <Icon className="h-6 w-6 shrink-0 text-domain-nutrition" aria-hidden />
      <span>
        <span className="block text-sm font-medium">{title}</span>
        <span className="block text-xs text-muted-foreground">{detail}</span>
      </span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Barcode
// ---------------------------------------------------------------------------

function BarcodeStep({
  code,
  onCode,
  onFound,
  onNotFound,
  onManual,
}: {
  code: string;
  onCode: (code: string) => void;
  onFound: (food: FoodResultView, own: { labelScanId: string | null; captureSource: string | null }) => void;
  onNotFound: (code: string) => void;
  onManual: () => void;
}) {
  const [message, setMessage] = React.useState<string | null>(null);
  const [outage, setOutage] = React.useState(false);
  const [looking, startLookup] = React.useTransition();

  const lookup = React.useCallback(
    (value: string) => {
      setMessage(null);
      setOutage(false);
      startLookup(async () => {
        try {
          const response = await lookupBarcodeAction(value);
          if (response.food) {
            onFound(response.food, {
              labelScanId: response.labelScanId ?? null,
              captureSource: response.captureSource ?? null,
            });
          } else if (response.notice) {
            // Lookup could not run — that is NOT "no such product".
            setOutage(true);
            setMessage(`${response.notice.label}: ${response.notice.message}`);
          } else {
            onNotFound(value);
          }
        } catch {
          setOutage(true);
          setMessage("The lookup couldn't be reached. Check your connection and try again.");
        }
      });
    },
    [onFound, onNotFound],
  );

  const onScanned = React.useCallback(
    (value: string) => {
      onCode(value);
      lookup(value);
    },
    [lookup, onCode],
  );
  const { videoRef, phase: cameraPhase, cameraSupported, cameraOn, start, stop } = useBarcodeCamera(onScanned);
  const valid = BARCODE_PATTERN.test(code);

  return (
    <div className="space-y-4">
      {cameraSupported ? (
        <div className="space-y-2">
          <div className="relative overflow-hidden rounded-lg border bg-muted/40">
            <video
              ref={videoRef}
              muted
              playsInline
              className={cn("aspect-[4/3] w-full object-cover sm:aspect-video", !cameraOn && "hidden")}
            />
            {cameraOn && (
              <div aria-hidden className="pointer-events-none absolute inset-x-8 top-1/2 h-0.5 -translate-y-1/2 bg-red-500/70" />
            )}
            {!cameraOn && (
              <div className="flex aspect-[4/3] w-full flex-col items-center justify-center gap-2 px-6 text-center sm:aspect-video">
                <Camera className="h-6 w-6 text-muted-foreground" aria-hidden />
                <p className="text-sm text-muted-foreground">{cameraIdleMessage(cameraPhase)}</p>
              </div>
            )}
          </div>
          {cameraOn ? (
            <Button type="button" variant="outline" className="w-full" disabled={cameraPhase === "starting"} onClick={stop}>
              {cameraPhase === "starting" ? <Loader2 className="animate-spin" /> : <CameraOff />}
              {cameraPhase === "starting" ? "Starting camera…" : "Stop camera"}
            </Button>
          ) : (
            <Button type="button" className="h-11 w-full" onClick={() => void start()} disabled={looking}>
              <Camera /> Start camera
            </Button>
          )}
        </div>
      ) : (
        <p className="rounded-lg border border-dashed px-3 py-2.5 text-sm text-muted-foreground">
          This browser has no camera access here. Type the digits printed under the bars instead.
        </p>
      )}

      <div className="space-y-1.5">
        <Label htmlFor="quick-add-barcode">Barcode</Label>
        <div className="flex gap-2">
          <Input
            id="quick-add-barcode"
            inputMode="numeric"
            autoComplete="off"
            placeholder="e.g. 3017620422003"
            value={code}
            onChange={(event) => onCode(event.target.value.replace(/\D/g, "").slice(0, 14))}
            onKeyDown={(event) => event.key === "Enter" && valid && lookup(code)}
          />
          <Button type="button" variant="secondary" disabled={!valid || looking} onClick={() => lookup(code)}>
            {looking ? <Loader2 className="animate-spin" /> : <Search />}
            Look up
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">8–14 digits, printed under the bars.</p>
      </div>

      {looking && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
          <Loader2 className="h-4 w-4 animate-spin" /> Looking up {code}…
        </p>
      )}

      {message && (
        <div className="space-y-2 rounded-lg border border-dashed px-3 py-2 text-sm text-muted-foreground" role="status">
          <p>{message}</p>
          {outage && (
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => lookup(code)} disabled={!valid}>
                <RefreshCw /> Try again
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => onNotFound(code)}>
                <ScanText /> Photograph the label instead
              </Button>
            </div>
          )}
        </div>
      )}

      <Button type="button" variant="link" className="h-auto px-0 text-sm" onClick={onManual}>
        Enter it by hand instead
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Label photo
// ---------------------------------------------------------------------------

interface ExtractSuccess {
  ok: true;
  scanId: string;
  status: "extracted" | "partial";
  note: string | null;
  draft: FoodDraft;
  extractionFlags: DraftFlag[];
}
interface ExtractFailure {
  ok: false;
  reason?: string;
  error: string;
}

function PhotoSlot({
  label,
  hint,
  file,
  preview,
  onPick,
  onClear,
  required,
}: {
  label: string;
  hint: string;
  file: File | null;
  preview: string | null;
  onPick: (file: File) => void;
  onClear: () => void;
  required?: boolean;
}) {
  const inputId = React.useId();
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <Label htmlFor={inputId}>
          {label}
          {required ? "" : " (optional)"}
        </Label>
        {file && (
          <button type="button" className="text-xs text-muted-foreground underline" onClick={onClear}>
            <X className="inline h-3 w-3" aria-hidden /> Remove
          </button>
        )}
      </div>
      <label
        htmlFor={inputId}
        className={cn(
          "flex min-h-32 cursor-pointer flex-col items-center justify-center gap-1 overflow-hidden rounded-lg border-2 border-dashed p-2 text-center text-sm text-muted-foreground hover:bg-accent",
          preview && "border-solid p-0",
        )}
      >
        {preview ? (
          // eslint-disable-next-line @next/next/no-img-element -- local blob: preview
          <img src={preview} alt={`${label} preview`} className="max-h-48 w-full object-contain" />
        ) : (
          <>
            <ImagePlus className="h-6 w-6" aria-hidden />
            <span className="font-medium text-foreground">Take or choose a photo</span>
            <span className="text-xs">{hint}</span>
          </>
        )}
      </label>
      {/* No `capture` attribute: iOS then offers both "Take Photo" and the library. */}
      <input
        id={inputId}
        type="file"
        accept="image/*"
        className="sr-only"
        onChange={(event) => {
          const picked = event.target.files?.[0];
          if (picked) onPick(picked);
          event.target.value = "";
        }}
      />
    </div>
  );
}

/** A picked photo and its local preview URL, revoked when replaced or unmounted. */
function usePickedPhoto(): [{ file: File; url: string } | null, (file: File | null) => void] {
  const [photo, setPhoto] = React.useState<{ file: File; url: string } | null>(null);
  const current = React.useRef<string | null>(null);
  const pick = React.useCallback((file: File | null) => {
    if (current.current) URL.revokeObjectURL(current.current);
    const next = file ? { file, url: URL.createObjectURL(file) } : null;
    current.current = next?.url ?? null;
    setPhoto(next);
  }, []);
  React.useEffect(
    () => () => {
      if (current.current) URL.revokeObjectURL(current.current);
    },
    [],
  );
  return [photo, pick];
}

function LabelStep({
  intro,
  barcode,
  onExtracted,
  onManual,
}: {
  intro: string | null;
  barcode: string;
  onExtracted: (state: ReviewState) => void;
  onManual: (partial?: Partial<ReviewState>) => void;
}) {
  const [panelPhoto, setPanel] = usePickedPhoto();
  const [frontPhoto, setFront] = usePickedPhoto();
  const panel = panelPhoto?.file ?? null;
  const front = frontPhoto?.file ?? null;
  const panelPreview = panelPhoto?.url ?? null;
  const frontPreview = frontPhoto?.url ?? null;
  const [phase, setPhase] = React.useState<"idle" | "compressing" | "reading">("idle");
  const [error, setError] = React.useState<string | null>(null);
  /** A result too poor to trust (unreadable): offer retake or continue by hand. */
  const [unreadable, setUnreadable] = React.useState<ExtractSuccess | null>(null);
  // The review step outlives this component; it gets its own object URL.
  const reviewPhoto = React.useRef<string | null>(null);

  async function extract() {
    if (!panel) return;
    setError(null);
    setUnreadable(null);
    setPhase("compressing");
    let form: FormData;
    try {
      const [panelSmall, panelRecord, frontSmall] = await Promise.all([
        compressImage(panel, MODEL_IMAGE),
        compressImage(panel, RECORD_IMAGE),
        front ? compressImage(front, MODEL_IMAGE) : Promise.resolve(null),
      ]);
      form = new FormData();
      form.append("panel", panelSmall, "panel.jpg");
      form.append("record", panelRecord, "record.jpg");
      if (frontSmall) form.append("front", frontSmall, "front.jpg");
      if (barcode) form.append("barcode", barcode);
      if (reviewPhoto.current) URL.revokeObjectURL(reviewPhoto.current);
      reviewPhoto.current = URL.createObjectURL(panelRecord);
    } catch (problem) {
      setPhase("idle");
      setError(problem instanceof ImageDecodeError ? problem.message : "This photo couldn't be prepared. Try another one.");
      return;
    }

    setPhase("reading");
    let result: ExtractSuccess | ExtractFailure;
    try {
      const response = await fetch("/api/nutrition/extract", { method: "POST", body: form });
      result = (await response.json().catch(() => ({ ok: false, error: `The label reader answered ${response.status}.` }))) as
        | ExtractSuccess
        | ExtractFailure;
    } catch {
      result = { ok: false, error: "Couldn't reach the server. Check your connection and try again." };
    }
    setPhase("idle");

    if (!result.ok) {
      setError(result.error);
      return;
    }
    const unreadableFlag = result.extractionFlags.find((flag) => flag.field === "label" && flag.level === "error");
    if (unreadableFlag) {
      setUnreadable(result);
      setError(unreadableFlag.message);
      return;
    }
    onExtracted(toReview(result));
  }

  function toReview(result: ExtractSuccess): ReviewState {
    return {
      draft: result.draft,
      extractionFlags: result.extractionFlags,
      captureSource: "label_scan",
      labelScanId: result.scanId,
      photoUrl: reviewPhoto.current,
      editingId: null,
      note: result.note,
    };
  }

  const busy = phase !== "idle";

  return (
    <div className="space-y-4">
      {intro && <p className="rounded-lg border border-dashed px-3 py-2 text-sm">{intro}</p>}

      <div className="grid gap-3 sm:grid-cols-2">
        <PhotoSlot
          label="Nutrition Facts panel"
          hint="Flat, in focus, the whole panel in frame"
          file={panel}
          preview={panelPreview}
          onPick={setPanel}
          onClear={() => setPanel(null)}
          required
        />
        <PhotoSlot
          label="Front of package"
          hint="For the name and brand"
          file={front}
          preview={frontPreview}
          onPick={setFront}
          onClear={() => setFront(null)}
        />
      </div>

      {error && (
        <div className="space-y-2 rounded-lg border border-amber-500/60 bg-amber-500/5 px-3 py-2 text-sm" role="alert">
          <p>{error}</p>
          <div className="flex flex-wrap gap-2">
            {unreadable && (
              <Button type="button" size="sm" variant="outline" onClick={() => onExtracted(toReview(unreadable))}>
                Continue with what was read
              </Button>
            )}
            <Button type="button" size="sm" variant="outline" onClick={() => onManual({ photoUrl: panelPreview ? reviewPhoto.current : null })}>
              <PencilLine /> Enter it by hand
            </Button>
          </div>
        </div>
      )}

      <Button type="button" className="h-11 w-full" disabled={!panel || busy} onClick={() => void extract()}>
        {busy ? <Loader2 className="animate-spin" /> : <ScanText />}
        {phase === "compressing" ? "Preparing photos…" : phase === "reading" ? "Reading the label…" : unreadable ? "Try again" : "Read the label"}
      </Button>
      {phase === "reading" && (
        <p className="text-center text-xs text-muted-foreground" role="status">
          This usually takes 5–20 seconds.
        </p>
      )}
    </div>
  );
}
