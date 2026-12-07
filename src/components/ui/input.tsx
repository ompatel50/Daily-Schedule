import * as React from "react";
import { cn } from "@/lib/utils";

type InputProps = React.InputHTMLAttributes<HTMLInputElement>;

/**
 * Phone-keyboard defaults derived from the input's type, applied only where
 * the call site did not decide for itself:
 *
 * * `number` → the decimal keypad (`inputMode="decimal"`), "done" key.
 * * `email` / `url` / `password` → no auto-capitalisation or autocorrect.
 * * `search` → the keyboard's Search key.
 *
 * Exported so the rules are unit-testable without a DOM.
 */
export function inputDefaults(props: InputProps): Partial<InputProps> {
  const type = props.type ?? "text";
  const defaults: Partial<InputProps> = {};
  if (type === "number") {
    defaults.inputMode = "decimal";
    defaults.enterKeyHint = "done";
  }
  if (type === "email" || type === "url" || type === "password") {
    defaults.autoCapitalize = "none";
    defaults.autoCorrect = "off";
    defaults.spellCheck = false;
  }
  if (type === "email") defaults.inputMode = "email";
  if (type === "url") defaults.inputMode = "url";
  if (type === "search") defaults.enterKeyHint = "search";
  return defaults;
}

/**
 * 16px text and a 44px row below `md`: iOS zooms the page into any focused
 * field under 16px, and 44px is the minimum comfortable tap height. Desktop
 * keeps the denser 14px / 36px.
 */
const Input = React.forwardRef<HTMLInputElement, InputProps>(({ className, type, ...props }, ref) => (
  <input
    type={type}
    ref={ref}
    {...inputDefaults({ type, ...props })}
    className={cn(
      "flex h-11 w-full min-w-0 rounded-md border border-input bg-background px-3 py-1 text-base shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 md:h-9 md:text-sm",
      className,
    )}
    {...props}
  />
));
Input.displayName = "Input";

export { Input };
