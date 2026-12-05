import { useEffect, useState } from "react";
import { Icons } from "../icons.js";
import { NumberInput } from "../NumberInput.js";
import { AnimatedDisclosure } from "../AnimatedDisclosure.js";
import { SliderField } from "../SliderField.js";
import { usePersistedBoolean } from "../../../hooks/use-persisted-boolean.js";
import { useT } from "../../../i18n/context.js";
import { lblCls } from "../../../lib/field-tokens.js";

/** SUM-5: the shared optional sampler-override shape for secondary-model
 *  contexts (summary / message-editor / ai-assistant). Every slot is
 *  optional and nullable — null/undefined means "inherit the context's
 *  effective default"; a consumer that exposes no knob simply omits the
 *  slot. All three modals assemble their request overrides through this
 *  type (AiGenParamsRow is the shared UI surface). */
export interface SecondaryGenOverrides {
  temperature?: number | null;
  maxOutputTokens?: number | null;
  contextBudget?: number | null;
}

export interface AiGenParamsRowProps {
  /** Resolved temperature (per-mode defaults applied at the call site). */
  temperature: number;
  onTemperatureChange: (value: number) => void;
  /** Resolved max output tokens (per-mode defaults applied at the call site). */
  maxTokens: number;
  onMaxTokensChange: (value: number) => void;
  /** Optional recent-messages control (chat message editor only). Keeps its steppers. */
  recentMessages?: { value: number; onChange: (value: number) => void };
  /** Optional context-length control (summary generation). Distinct from maxOutputTokens:
   * contextBudget caps the assembled prompt's token budget (input side), whereas
   * maxTokens caps the model's reply length (output side). */
  contextBudget?: { value: number; onChange: (value: number) => void };
  /** A direct link to this field opens the disclosure and takes focus on entry. */
  focusContextBudgetOnMount?: boolean;
}

/**
 * Shared generation-params area for the AI-assistant modals: a persisted,
 * default-collapsed "Advanced settings" accordion holding temperature
 * (a `SliderField` scrubber: label and value inside, exact values typed
 * through its inline editor) and max-tokens, plus an optional
 * recent-messages field.
 *
 * Chrome follows the VibeMdView Accordion pattern: bordered container,
 * full-width trigger row with `aria-expanded`, `Icons.Caret` flip, content
 * KEPT MOUNTED and toggled via a `hidden` class (NOT conditional unmount) —
 * slider/field state survives collapse and the existing label assertions in
 * `MessageAiEditorModal.test.tsx` keep passing. Open state persists globally
 * (both modals share it) via `usePersistedBoolean`.
 *
 * AI_ASSISTANT_SHELL_REFACTOR_REPORT Step 2 + AI_ASSISTANT_MODAL_REDESIGN_REPORT
 * (landed as one component, one commit, per the redesign report's convergence).
 */
export function AiGenParamsRow({
  temperature,
  onTemperatureChange,
  maxTokens,
  onMaxTokensChange,
  recentMessages,
  contextBudget,
  focusContextBudgetOnMount = false,
}: AiGenParamsRowProps) {
  const { t } = useT();
  const [isOpen, setIsOpen] = usePersistedBoolean("ai:gen-params:open", false);
  const [focusBudget, setFocusBudget] = useState(focusContextBudgetOnMount && !!contextBudget);
  // Expand in the same paint as the focus request: a closed disclosure is inert.
  const expanded = isOpen || focusBudget;
  useEffect(() => {
    if (!focusBudget) return;
    setIsOpen(true);
    setFocusBudget(false);
  }, [focusBudget, setIsOpen]);

  return (
    <div className="mb-4 overflow-hidden rounded-lg border border-border bg-s2">
      <button
        type="button"
        className="flex w-full cursor-pointer items-center justify-between bg-surface px-4 py-2.5 font-ui text-[calc(var(--ui-fs)-2px)] font-medium text-t2 transition-colors hover:bg-s2"
        onClick={() => setIsOpen((o) => !o)}
        aria-expanded={expanded}
      >
        <span>{t("ai_advanced_settings")}</span>
        <Icons.Caret direction={expanded ? "d" : "l"} />
      </button>
      <AnimatedDisclosure open={expanded} keepMounted className="px-4">
        <div className="space-y-3 py-4">
          {/* Temperature: one scrubber field. Drag or arrows to nudge, double-click / Enter to type an exact value. */}
          <SliderField
            label={t("ai_param_temperature")}
            min={0}
            max={2}
            step={0.1}
            value={temperature}
            onChange={onTemperatureChange}
          />
          {/* Max tokens (+ optional recent messages) — no steppers on max-tokens */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={lblCls}>{t("ai_param_max_tokens")}</label>
              <NumberInput min={256} max={64000} hideControls value={maxTokens} onChange={onMaxTokensChange} className="w-full" />
            </div>
            {recentMessages && (
              <div>
                <label className={lblCls}>{t("ai_quickpill_recent_messages")}</label>
                <NumberInput min={1} max={100} value={recentMessages.value} onChange={recentMessages.onChange} className="w-full" />
              </div>
            )}
            {contextBudget && (
              <label className="min-w-0">
                <span className={lblCls}>{t("ai_param_context_budget")}</span>
                <NumberInput min={1000} max={1000000} hideControls value={contextBudget.value}
                  onChange={contextBudget.onChange} className="w-full" autoFocus={focusBudget} />
              </label>
            )}
          </div>
        </div>
      </AnimatedDisclosure>
    </div>
  );
}
