import { useRef, useState, useEffect } from "react";
import { cn } from "../../lib/cn.js";
import { isTextComposing } from "../../lib/is-text-composing.js";
import { useT } from "../../i18n/context.js";

const MinusIcon = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8">
    <line x1="2" y1="8" x2="14" y2="8" />
  </svg>
);

const PlusIcon = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8">
    <line x1="8" y1="2" x2="8" y2="14" />
    <line x1="2" y1="8" x2="14" y2="8" />
  </svg>
);

interface NumberInputOptions {
  /** Passed to the real `<input>` for `<label htmlFor>` association. */
  id?: string;
  /** Accessible name when no visible `<label htmlFor>` names the input. */
  ariaLabel?: string;
  /** Fires after the blur commit; the event tells callers where focus is going (`relatedTarget`). */
  onBlur?: (event: React.FocusEvent<HTMLInputElement>) => void;
  /** Observes raw edits before commit, for forms that validate or save several fields together. */
  onDraftChange?: (text: string) => void;
  /** Optional controlled text for a form that owns validation and the draft lifetime. */
  draftText?: string;
  min?: number;
  max?: number;
  step?: number;
  disabled?: boolean;
  className?: string;
  inputClassName?: string;
  hideControls?: boolean;
  /** Focuses the input and selects its text on mount (inline editors). */
  autoFocus?: boolean;
  /** Fires on Escape; the caller decides what cancelling means (the input itself keeps its text). */
  onEscape?: () => void;
  /** Test id placed on the real `<input>`, not on the wrapper. */
  inputTestId?: string;
}

export type NumberInputProps = NumberInputOptions & (
  | { nullable?: false; value: number; onChange: (val: number) => void }
  | { nullable: true; value: number | null; onChange: (val: number | null) => void }
);

export function NumberInput({
  value,
  onChange,
  nullable,
  id,
  ariaLabel,
  onBlur,
  onDraftChange,
  draftText,
  min = -Infinity,
  max = Infinity,
  step = 1,
  disabled = false,
  className,
  inputClassName,
  hideControls = false,
  autoFocus = false,
  onEscape,
  inputTestId,
}: NumberInputProps) {
  const { t } = useT();
  const savedText = value === null ? "" : String(value);
  const [internalVal, setInternalVal] = useState<string>(savedText);
  const text = draftText ?? internalVal;
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (document.activeElement !== inputRef.current) {
      setInternalVal(savedText);
    }
  }, [savedText]);

  useEffect(() => {
    if (!autoFocus) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [autoFocus]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    const handleWheel = (e: WheelEvent) => {
      if (document.activeElement === el) {
        e.preventDefault();
      }
    };
    el.addEventListener("wheel", handleWheel, { passive: false });
    return () => el.removeEventListener("wheel", handleWheel);
  }, []);

  const clampAndSnap = (val: number) => {
    return Math.max(min, Math.min(max, val));
  };

  const parseNullableDraft = () => {
    if (!/^[+-]?\d+(?:\.\d+)?$/.test(text)) return NaN;
    const parsed = Number(text);
    return Number.isFinite(parsed) && (!Number.isInteger(step) || Number.isSafeInteger(parsed)) ? parsed : NaN;
  };

  const handleBlur = (e: React.FocusEvent<HTMLInputElement>) => {
    if (nullable && text === "") {
      if (value !== null) onChange(null);
    } else {
      let parsed = nullable ? parseNullableDraft() : parseFloat(text);
      if (isNaN(parsed) || (nullable && (parsed < min || parsed > max))) {
        setInternalVal(savedText);
      } else {
        parsed = clampAndSnap(parsed);
        setInternalVal(String(parsed));
        if (parsed !== value) onChange(parsed);
      }
    }
    onBlur?.(e);
  };

  const adjustValue = (delta: number) => {
    if (disabled) return;
    let current = nullable ? parseNullableDraft() : parseFloat(text);
    const blank = nullable && (text === "" || (value === null && isNaN(current)));
    if (blank && delta < 0) return;
    if (isNaN(current)) current = blank ? (Number.isFinite(min) ? min - delta : 0) : (value ?? 0);
    
    // Fix floating point math issues (e.g. 0.1 + 0.2 = 0.30000000000000004)
    const factor = 10000;
    const next = clampAndSnap(Math.round((current + delta) * factor) / factor);
    
    setInternalVal(String(next));
    onDraftChange?.(String(next));
    onChange(next);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // A composing Enter confirms the input method's candidate text, not the
    // user's commit — it blurs nothing; leave the event to the IME (see the
    // shared predicate; ZH_CN_LOCALE_PLAN, ZH-23).
    if (isTextComposing(e)) return;
    if (e.key === "ArrowUp") {
      e.preventDefault();
      adjustValue(step);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      adjustValue(-step);
    } else if (e.key === "Enter") {
      e.currentTarget.blur();
    } else if (e.key === "Escape") {
      onEscape?.();
    }
  };

  return (
    <div
      className={cn(
        "flex h-8 items-center overflow-hidden rounded-md border border-border bg-s2 transition-colors focus-within:border-accent",
        disabled && "opacity-50 pointer-events-none",
        className
      )}
    >
      {!hideControls && (
        <button
          type="button"
          aria-label={t("number_decrease")}
          tabIndex={-1}
          disabled={disabled || (nullable && text === "") || (value !== null && value <= min)}
          onClick={() => adjustValue(-step)}
          className="flex h-full w-8 shrink-0 items-center justify-center text-t3 transition-[background-color,color,transform] duration-150 ease-out hover:bg-s3 hover:text-t1 active:scale-[0.96] disabled:pointer-events-none disabled:opacity-30"
        >
          <MinusIcon />
        </button>
      )}
      <input
        ref={inputRef}
        id={id}
        aria-label={ariaLabel}
        type="text"
        inputMode="decimal"
        className={cn(
          // tabular-nums: digits are equal-width so the value doesn't shift the
          // input width (and surrounding layout) as it changes via +/- buttons.
          "h-full w-full min-w-0 bg-transparent px-1 font-ui text-[calc(var(--ui-fs)-1px)] tabular-nums text-t1 outline-none",
          hideControls ? "px-3 text-left" : "text-center",
          inputClassName
        )}
        value={text}
        disabled={disabled}
        data-testid={inputTestId}
        onChange={(e) => {
          setInternalVal(e.target.value);
          onDraftChange?.(e.target.value);
        }}
        onBlur={handleBlur}
        onKeyDown={handleKeyDown}
      />
      {!hideControls && (
        <button
          type="button"
          aria-label={t("number_increase")}
          tabIndex={-1}
          disabled={disabled || (value !== null && !(nullable && text === "") && value >= max)}
          onClick={() => adjustValue(step)}
          className="flex h-full w-8 shrink-0 items-center justify-center text-t3 transition-[background-color,color,transform] duration-150 ease-out hover:bg-s3 hover:text-t1 active:scale-[0.96] disabled:pointer-events-none disabled:opacity-30"
        >
          <PlusIcon />
        </button>
      )}
    </div>
  );
}
