"use client";

import * as React from "react";

/**
 * The Web Speech API, where the browser has it (webkitSpeechRecognition in
 * iPhone Safari). Audio goes to the browser's own speech service only; this
 * app receives text. Where it is missing or refused — including some iOS
 * home-screen apps — `fallback` turns true and the UI points at the
 * keyboard's dictation mic instead.
 */

interface SpeechAlternative {
  transcript: string;
}
interface SpeechResult {
  isFinal: boolean;
  0: SpeechAlternative;
  length: number;
}
interface SpeechResultEvent {
  resultIndex: number;
  results: ArrayLike<SpeechResult>;
}
interface SpeechErrorEvent {
  error: string;
}
interface Recognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onresult: ((event: SpeechResultEvent) => void) | null;
  onerror: ((event: SpeechErrorEvent) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type RecognitionCtor = new () => Recognition;

function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const scope = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

export type SpeechProblem = "unsupported" | "denied" | "no-speech" | "failed";

export const SPEECH_PROBLEM_TEXT: Record<SpeechProblem, string> = {
  unsupported: "Voice input isn't available in this browser.",
  denied: "Voice input isn't allowed here.",
  "no-speech": "Didn't catch anything — try again.",
  failed: "Voice input stopped unexpectedly.",
};

export function useSpeechCapture(onFinal: (transcript: string) => void) {
  const [listening, setListening] = React.useState(false);
  const [interim, setInterim] = React.useState("");
  const [problem, setProblem] = React.useState<SpeechProblem | null>(null);
  const recognition = React.useRef<Recognition | null>(null);
  const finalText = React.useRef("");
  const onFinalRef = React.useRef(onFinal);
  React.useEffect(() => {
    onFinalRef.current = onFinal;
  }, [onFinal]);

  const stop = React.useCallback(() => {
    recognition.current?.stop();
  }, []);

  const start = React.useCallback(() => {
    const Ctor = recognitionCtor();
    if (!Ctor) {
      setProblem("unsupported");
      return;
    }
    recognition.current?.abort();
    setProblem(null);
    setInterim("");
    finalText.current = "";
    let instance: Recognition;
    try {
      instance = new Ctor();
    } catch {
      setProblem("unsupported");
      return;
    }
    instance.lang = typeof navigator !== "undefined" ? navigator.language || "en-US" : "en-US";
    instance.interimResults = true;
    instance.continuous = false;
    instance.maxAlternatives = 1;
    instance.onresult = (event) => {
      let live = "";
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        if (result.isFinal) finalText.current = `${finalText.current} ${result[0].transcript}`.trim();
        else live += result[0].transcript;
      }
      setInterim(`${finalText.current} ${live}`.trim());
    };
    instance.onerror = (event) => {
      if (event.error === "not-allowed" || event.error === "service-not-allowed") setProblem("denied");
      else if (event.error === "no-speech") setProblem("no-speech");
      else if (event.error !== "aborted") setProblem("failed");
    };
    instance.onend = () => {
      setListening(false);
      setInterim("");
      recognition.current = null;
      const text = finalText.current.trim();
      finalText.current = "";
      if (text) onFinalRef.current(text);
    };
    recognition.current = instance;
    try {
      instance.start();
      setListening(true);
    } catch {
      recognition.current = null;
      setProblem("failed");
    }
  }, []);

  React.useEffect(() => () => recognition.current?.abort(), []);

  const clearProblem = React.useCallback(() => setProblem(null), []);
  return { listening, interim, problem, start, stop, clearProblem };
}
