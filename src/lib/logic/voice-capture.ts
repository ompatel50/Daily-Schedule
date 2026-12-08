import { HEALTH_CAPTURE_ALIASES } from "@/lib/logic/capture";

/**
 * Voice capture: one spoken sentence → one or more capture lines, each of
 * which then goes through the ordinary `parseCapture` and is confirmed in the
 * capture dialog before anything is saved. Pure and deterministic — no model.
 *
 *   "two eggs and toast for breakfast, remind me to pay rent Friday"
 *     → ["ate 2 eggs and toast for breakfast", "remember to pay rent Friday"]
 *
 * Splitting is conservative: a clause is only cut off where the next part
 * starts like a capture of its own ("remind me…", "spent…", "ran…"). Lists
 * inside one capture ("eggs, toast and coffee") stay together, and nothing
 * said is ever dropped — at worst a line reads as one longer capture.
 */

export const MAX_SPOKEN_CLAUSES = 8;

const NUMBER_WORDS: Record<string, string> = {
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  eleven: "11",
  twelve: "12",
  half: "0.5",
};

/** Words that start a capture of their own (parseCapture's prefixes and verbs). */
const LEAD_WORDS = [
  "remember to",
  "remind me",
  "todo",
  "to do",
  "task",
  "note",
  "inbox",
  "spent",
  "bought",
  "paid",
  "got paid",
  "received",
  "earned",
  "ate",
  "eating",
  "had",
  "did",
  "skipped",
  "ran",
  "jogged",
  "walked",
  "hiked",
  "cycled",
  "biked",
  "swam",
  "rowed",
  ...HEALTH_CAPTURE_ALIASES.map((entry) => entry.alias),
];

function escape(word: string): string {
  return word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
}

const LEAD = `(?:${[...LEAD_WORDS].sort((a, b) => b.length - a.length).map(escape).join("|")})\\b`;
const STARTS_WITH_LEAD = new RegExp(`^${LEAD}`, "i");
/** " and remind me…", " then ran…", " also spent…" — a joiner before a new capture. */
const JOINER_BEFORE_LEAD = new RegExp(`\\s+(?:and then|and also|and|then|also|plus)\\s+(?=${LEAD})`, "gi");
const MEAL_PHRASE = /\b(?:for|at)\s+(?:breakfast|brunch|lunch|dinner|supper)\b|\bas a snack\b/i;

const SEPARATOR = "\u0000";

function normalizeClause(clause: string): string {
  let text = clause
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:and then|and also|and|then|also|plus|oh and)\s+/i, "")
    .replace(/[,.;:!?\s]+$/, "");
  // Spoken numbers in front of a noun: "two eggs" → "2 eggs".
  text = text.replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|half)\b(?=\s+[a-z])/gi, (word) => {
    return NUMBER_WORDS[word.toLowerCase()];
  });
  text = text.replace(/\b0\.5 (?:a|an)\s+/gi, "0.5 ");
  // The way people say a reminder → the task prefix parseCapture knows.
  text = text.replace(/^(?:please\s+)?remind me to\s+/i, "remember to ");
  text = text.replace(/^(?:please\s+)?(?:add a task to|i need to)\s+/i, "remember to ");
  text = text.replace(/^to do\s+/i, "todo ");
  // Food said without a verb, but with its meal: "eggs and toast for breakfast".
  if (!STARTS_WITH_LEAD.test(text) && MEAL_PHRASE.test(text)) text = `ate ${text}`;
  return text;
}

export function splitSpokenCapture(transcript: string): string[] {
  const text = transcript.replace(/\s+/g, " ").trim();
  if (!text) return [];

  // Hard boundaries: sentence ends (not decimal points) and semicolons.
  const sentences = text.split(/[!?;]+|\.(?=\s|$)/).map((part) => part.trim()).filter(Boolean);

  const clauses: string[] = [];
  for (const sentence of sentences) {
    const pieces = sentence.replace(JOINER_BEFORE_LEAD, SEPARATOR).split(SEPARATOR);
    for (const piece of pieces) {
      // Commas split only before a new capture; otherwise they're a list.
      const parts = piece.split(/\s*,\s*/);
      let current = parts[0];
      for (const part of parts.slice(1)) {
        const candidate = part.replace(/^(?:and then|and also|and|then|also|plus)\s+/i, "");
        if (STARTS_WITH_LEAD.test(candidate)) {
          clauses.push(current);
          current = candidate;
        } else {
          current = `${current}, ${part}`;
        }
      }
      clauses.push(current);
    }
  }

  const out = clauses.map(normalizeClause).filter((clause) => clause.length > 0);
  if (out.length <= MAX_SPOKEN_CLAUSES) return out;
  // Never drop speech: the overflow rides along in the last line.
  return [...out.slice(0, MAX_SPOKEN_CLAUSES - 1), out.slice(MAX_SPOKEN_CLAUSES - 1).join(", ")];
}
