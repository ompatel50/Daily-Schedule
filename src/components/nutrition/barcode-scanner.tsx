"use client";

import * as React from "react";
import { Barcode, Camera, CameraOff, Loader2, Plus, ScanText, Search } from "lucide-react";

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
import { cn } from "@/lib/utils";
import { CustomFoodDialog } from "@/components/nutrition/custom-food-dialog";
import { QuickAddFoodDialog } from "@/components/nutrition/quick-add-food";
import {
  BARCODE_PATTERN,
  cameraIdleMessage,
  useBarcodeCamera,
} from "@/components/nutrition/use-barcode-camera";
import type { MealType } from "@/lib/enums";
import { lookupBarcodeAction, type FoodResultView } from "@/server/actions/food-search";

/**
 * Barcode scanning for the food search, with no upload: frames decode
 * entirely inside the browser — the native `BarcodeDetector` API where the
 * engine has one, and a bundled ZXing decoder (lazy-loaded, ~local only)
 * everywhere else — so no image or camera frame ever leaves the device.
 * Only the digits go to the barcode lookup, exactly as if they were typed.
 *
 * The camera starts only from a direct click on "Start camera", never on
 * mount or on the dialog opening, and every track is stopped the moment the
 * dialog closes (camera lifecycle: use-barcode-camera.ts, shared with Quick
 * Add Food). Browsers without a camera get the same lookup through manual
 * entry, and an unknown code offers "photograph the label" or "add it as a
 * custom food" with the digits pre-filled so the next scan resolves locally.
 */



export function BarcodeScannerButton({
  onFound,
  date,
  defaultMealType,
}: {
  onFound: (food: FoodResultView) => void;
  date: string;
  defaultMealType: MealType;
}) {
  const [open, setOpen] = React.useState(false);

  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        <Barcode /> Scan barcode
      </Button>
      {/* Mounted only while open, so unmount cleanup is a second guarantee the
          camera never outlives the dialog. */}
      {open && (
        <BarcodeScannerDialog
          date={date}
          defaultMealType={defaultMealType}
          onClose={() => setOpen(false)}
          onFound={(food) => {
            setOpen(false);
            onFound(food);
          }}
        />
      )}
    </>
  );
}

function BarcodeScannerDialog({
  onClose,
  onFound,
  date,
  defaultMealType,
}: {
  onClose: () => void;
  onFound: (food: FoodResultView) => void;
  date: string;
  defaultMealType: MealType;
}) {
  const [manual, setManual] = React.useState("");
  const [message, setMessage] = React.useState<string | null>(null);
  /** A code every reachable source answered "no such product" for. */
  const [unknownCode, setUnknownCode] = React.useState<string | null>(null);
  const [addOpen, setAddOpen] = React.useState(false);
  const [labelOpen, setLabelOpen] = React.useState(false);
  const [looking, startLookup] = React.useTransition();

  const lookup = React.useCallback(
    (code: string) => {
      setMessage(null);
      setUnknownCode(null);
      startLookup(async () => {
        const response = await lookupBarcodeAction(code);
        if (response.food) {
          onFound(response.food);
          return;
        }
        if (response.notice) {
          setMessage(`${response.notice.label}: ${response.notice.message}`);
          return;
        }
        // A definitive miss — offer the label photo, or manual creation, both
        // pre-filled with the code so the next scan resolves locally.
        setUnknownCode(code);
        setMessage(`No product with barcode ${code} was found.`);
      });
    },
    [onFound],
  );

  const onScanned = React.useCallback(
    (code: string) => {
      setManual(code);
      lookup(code);
    },
    [lookup],
  );

  // Live scanning needs a camera; the DECODER is never the blocker — engines
  // without the native BarcodeDetector get the bundled ZXing fallback.
  const { videoRef, phase, cameraSupported: scanSupported, start, stop, cameraOn } = useBarcodeCamera(onScanned);
  const stopCamera = stop;
  const startCamera = React.useCallback(() => {
    setMessage(null);
    setUnknownCode(null);
    return start();
  }, [start]);
  const manualValid = BARCODE_PATTERN.test(manual);

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) {
          stopCamera();
          onClose();
        }
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Scan a barcode</DialogTitle>
          <DialogDescription>
            Scanning happens entirely on this device — no image or camera frame ever leaves it.
            Only the barcode digits are sent to Open Food Facts (and USDA, if set up).
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {scanSupported ? (
            <div className="space-y-2">
              <div className="relative overflow-hidden rounded-lg border bg-muted/40">
                {/* Mounted whether or not the camera runs, so the ref exists
                    the moment the start click needs it. */}
                <video
                  ref={videoRef}
                  muted
                  playsInline
                  className={cn("aspect-video w-full object-cover", !cameraOn && "hidden")}
                />
                {!cameraOn && (
                  <div className="flex aspect-video w-full flex-col items-center justify-center gap-2 px-6 text-center">
                    <Camera className="h-6 w-6 text-muted-foreground" aria-hidden />
                    <p className="text-sm text-muted-foreground">{cameraIdleMessage(phase)}</p>
                  </div>
                )}
              </div>
              {cameraOn ? (
                <Button
                  type="button"
                  variant="outline"
                  className="w-full"
                  disabled={phase === "starting"}
                  onClick={stopCamera}
                >
                  {phase === "starting" ? <Loader2 className="animate-spin" /> : <CameraOff />}
                  {phase === "starting" ? "Starting camera…" : "Stop camera"}
                </Button>
              ) : (
                <Button type="button" className="w-full" onClick={() => void startCamera()}>
                  <Camera /> Start camera
                </Button>
              )}
            </div>
          ) : (
            <p className="rounded-lg border border-dashed px-3 py-2.5 text-sm text-muted-foreground">
              This browser has no camera access here, so live scanning isn&apos;t available.
              Type the digits printed under the bars instead — the lookup is the same.
            </p>
          )}

          <div className="space-y-1.5">
            <Label htmlFor="barcode-manual">Barcode</Label>
            <div className="flex gap-2">
              <Input
                id="barcode-manual"
                inputMode="numeric"
                autoComplete="off"
                placeholder="e.g. 3017620422003"
                value={manual}
                onChange={(event) => setManual(event.target.value.replace(/\D/g, "").slice(0, 14))}
                onKeyDown={(event) => event.key === "Enter" && manualValid && lookup(manual)}
              />
              <Button
                type="button"
                variant="secondary"
                disabled={!manualValid || looking}
                onClick={() => lookup(manual)}
              >
                {looking ? <Loader2 className="animate-spin" /> : <Search />}
                Look up
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">8–14 digits, printed under the bars.</p>
          </div>

          {message && (
            <div className="space-y-2 rounded-lg border border-dashed px-3 py-2 text-sm text-muted-foreground">
              <p>{message}</p>
              {unknownCode && (
                <div className="flex flex-wrap gap-2">
                  <Button type="button" size="sm" onClick={() => setLabelOpen(true)}>
                    <ScanText /> Photograph the label
                  </Button>
                  <Button type="button" variant="outline" size="sm" onClick={() => setAddOpen(true)}>
                    <Plus /> Add it as a custom food
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      </DialogContent>

      {/* Unknown code → manual creation, pre-filled with the digits so the
          next scan of this product resolves locally. Saving loops straight
          back into the lookup, which now hits the new local row. */}
      {unknownCode && (
        <CustomFoodDialog
          open={addOpen}
          onOpenChange={setAddOpen}
          initialBarcode={unknownCode}
          onSaved={() => {
            setAddOpen(false);
            lookup(unknownCode);
          }}
        />
      )}
      {unknownCode && labelOpen && (
        <QuickAddFoodDialog
          date={date}
          defaultMealType={defaultMealType}
          initialStep="label"
          initialBarcode={unknownCode}
          onClose={() => setLabelOpen(false)}
          onSaved={() => {
            setLabelOpen(false);
            onClose();
          }}
        />
      )}
    </Dialog>
  );
}
