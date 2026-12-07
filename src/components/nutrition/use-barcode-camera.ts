"use client";

import * as React from "react";
import type { IScannerControls } from "@zxing/browser";

/**
 * Live retail-barcode decoding from the camera, entirely on-device: the
 * native `BarcodeDetector` where the engine has one (Chrome/Android), and a
 * bundled ZXing decoder — lazy-loaded only when actually needed — everywhere
 * else (iPhone Safari, Firefox). No frame ever leaves the browser; only the
 * decoded digits reach the caller.
 *
 * Shared by the quick-log scanner (barcode-scanner.tsx) and Quick Add Food
 * (quick-add-food.tsx), so there is one camera lifecycle to get right:
 *  * the camera starts only from `start()`, called from a user's click —
 *    never on mount (iOS also requires the gesture);
 *  * `stop()` stops every track (the camera light goes off), and unmounting
 *    the component stops it too;
 *  * getUserMedia needs a secure context — HTTPS, or localhost in dev.
 */

/** The minimal slice of the (not yet in TypeScript's DOM lib) native API. */
interface DetectedBarcode {
  rawValue: string;
}
interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<DetectedBarcode[]>;
}
type BarcodeDetectorCtor = new (options?: { formats?: string[] }) => BarcodeDetectorLike;

/** Retail food codes only — EAN/UPC. A QR code is not a product. */
const BARCODE_FORMATS = ["ean_13", "ean_8", "upc_a", "upc_e"];
export const BARCODE_PATTERN = /^\d{8,14}$/;
const DETECT_INTERVAL_MS = 250;

function barcodeDetectorCtor(): BarcodeDetectorCtor | null {
  if (typeof window === "undefined") return null;
  const ctor = (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
  return typeof ctor === "function" ? (ctor as BarcodeDetectorCtor) : null;
}

export function cameraAvailable(): boolean {
  return typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia);
}

export type CameraPhase = "idle" | "starting" | "scanning" | "denied" | "failed" | "insecure";

export function useBarcodeCamera(onScanned: (code: string) => void) {
  const cameraSupported = React.useMemo(() => cameraAvailable(), []);
  const videoRef = React.useRef<HTMLVideoElement | null>(null);
  const streamRef = React.useRef<MediaStream | null>(null);
  const detectorRef = React.useRef<BarcodeDetectorLike | null>(null);
  const zxingControlsRef = React.useRef<IScannerControls | null>(null);
  const timerRef = React.useRef<number | null>(null);
  const detectBusyRef = React.useRef(false);
  const onScannedRef = React.useRef(onScanned);
  const [phase, setPhase] = React.useState<CameraPhase>("idle");

  React.useEffect(() => {
    onScannedRef.current = onScanned;
  }, [onScanned]);

  const stop = React.useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    zxingControlsRef.current?.stop();
    zxingControlsRef.current = null;
    // Stopping every track is what turns the camera light off.
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    detectorRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  // Unmounting must never leave the camera running.
  React.useEffect(() => stop, [stop]);

  /** A plausible retail code on a frame: stop, then hand it over. */
  const found = React.useCallback(
    (code: string) => {
      stop();
      setPhase("idle");
      onScannedRef.current(code);
    },
    [stop],
  );

  const detectFrame = React.useCallback(async () => {
    const video = videoRef.current;
    const detector = detectorRef.current;
    if (!video || !detector || detectBusyRef.current || video.readyState < 2) return;
    detectBusyRef.current = true;
    try {
      const codes = await detector.detect(video);
      const code = codes.map((barcode) => barcode.rawValue.trim()).find((value) => BARCODE_PATTERN.test(value));
      if (code) found(code);
    } catch {
      // A frame that fails to decode is just the next frame's problem.
    } finally {
      detectBusyRef.current = false;
    }
  }, [found]);

  const startZxing = React.useCallback(
    async (video: HTMLVideoElement) => {
      const [{ BrowserMultiFormatReader }, { BarcodeFormat, DecodeHintType }] = await Promise.all([
        import("@zxing/browser"),
        import("@zxing/library"),
      ]);
      const hints = new Map();
      hints.set(DecodeHintType.POSSIBLE_FORMATS, [
        BarcodeFormat.EAN_13,
        BarcodeFormat.EAN_8,
        BarcodeFormat.UPC_A,
        BarcodeFormat.UPC_E,
      ]);
      const reader = new BrowserMultiFormatReader(hints);
      // Attaches to OUR already-running video element; never opens a stream of its own.
      zxingControlsRef.current = await reader.decodeFromVideoElement(video, (result) => {
        const text = result?.getText().trim();
        if (text && BARCODE_PATTERN.test(text)) found(text);
      });
    },
    [found],
  );

  /** Call only from a click handler. */
  const start = React.useCallback(async () => {
    if (typeof window !== "undefined" && window.isSecureContext === false) {
      setPhase("insecure");
      return;
    }
    if (!cameraAvailable()) return;
    const ctor = barcodeDetectorCtor();

    setPhase("starting");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
        audio: false,
      });
      streamRef.current = stream;
      const video = videoRef.current;
      if (!video) {
        stop();
        setPhase("idle");
        return;
      }
      video.srcObject = stream;
      await video.play();
      if (ctor) {
        try {
          detectorRef.current = new ctor({ formats: BARCODE_FORMATS });
        } catch {
          // An engine that rejects the format list still detects with defaults.
          detectorRef.current = new ctor();
        }
        timerRef.current = window.setInterval(() => void detectFrame(), DETECT_INTERVAL_MS);
      } else {
        await startZxing(video);
      }
      setPhase("scanning");
    } catch (error) {
      stop();
      const denied =
        error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "SecurityError");
      setPhase(denied ? "denied" : "failed");
    }
  }, [detectFrame, startZxing, stop]);

  const halt = React.useCallback(() => {
    stop();
    setPhase("idle");
  }, [stop]);

  return { videoRef, phase, cameraSupported, start, stop: halt, cameraOn: phase === "scanning" || phase === "starting" };
}

/** The sentence shown in the viewfinder while the camera is off. */
export function cameraIdleMessage(phase: CameraPhase): string {
  switch (phase) {
    case "denied":
      return "Camera access was declined. Allow it in your browser's site settings, or type the barcode below.";
    case "failed":
      return "The camera could not be started. Type the barcode below instead.";
    case "insecure":
      return "The camera needs a secure (https://) connection. Type the barcode below instead.";
    default:
      return "The camera stays off until you start it, and stops when this closes.";
  }
}
