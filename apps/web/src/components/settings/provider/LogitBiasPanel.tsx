/**
 * LogitBiasPanel — Token Workbench for biasing individual tokens.
 *
 * Workflow:
 * 1. User types text in the input
 * 2. Clicks "Tokenize" → API call → tokens shown as chips
 * 3. Each token chip has a bias slider (-100 to 100)
 * 4. User can also manually add a token ID
 * 5. Toggle enables/disables the entire feature
 *
 * When provider doesn't support logit bias, shows soft-disabled state.
 */

import React, { useState, useCallback } from "react";
import { useT } from "../../../i18n/context.js";
import { cn } from "../../../lib/cn.js";
import { TextInput } from "../../shared/text-input.js";
import { CustomTooltip } from "../../shared/Tooltip.js";
import { apiFetch } from "../../../api/client.js";
import { Slider } from "../../shared/slider.js";
import { Ic } from "../../shared/icons.js";

// ── Types ──────────────────────────────────────────────────────────

interface LogitBiasEntry {
  tokenId: number;
  bias: number;
  text?: string;
  sourceText?: string;
  model?: string;
}

interface LogitBiasPanelProps {
  entries: LogitBiasEntry[];
  onChange: (entries: LogitBiasEntry[]) => void;
  disabled?: boolean;
  /** Whether this provider/model supports logit bias */
  supported: boolean;
  /** Model used to choose tokenizer IDs. */
  model?: string;
}

// ── Bias Row ───────────────────────────────────────────────────────

function BiasRow({
  entry,
  onUpdate,
  onRemove,
  disabled = false,
  stale = false,
}: {
  entry: LogitBiasEntry;
  onUpdate: (e: LogitBiasEntry) => void;
  onRemove: () => void;
  disabled?: boolean;
  stale?: boolean;
}) {
  const { t } = useT();
  const biasColor = entry.bias === 0
    ? "text-t3"
    : entry.bias < 0
      ? "text-danger"
      : "text-success";

  return (
    <div
      role="group"
      aria-label={`${t("logit_bias_label")} #${entry.tokenId}`}
      className={cn("flex flex-wrap items-center gap-2 rounded-lg border bg-s2 px-3 py-2 transition-colors", stale ? "border-warning/50 opacity-60" : "border-border hover:border-border2")}
    >
      {/* Token text / ID */}
      <div className="flex min-w-0 flex-[1_1_10rem] flex-wrap items-center gap-1.5">
        {entry.text ? (
          <span className="min-w-0 max-w-full [overflow-wrap:anywhere] whitespace-pre-wrap rounded bg-s3 px-1.5 py-0.5 font-mono text-[calc(var(--ui-fs)-3px)] text-t1">
            "{entry.text}"
          </span>
        ) : null}
        <span className="font-mono text-[calc(var(--ui-fs)-4px)] text-t3">#{entry.tokenId}</span>
        {stale && <span className="rounded bg-warning/10 px-1 py-0.5 font-ui text-[calc(var(--ui-fs)-5px)] uppercase tracking-wide text-warning">{t("stale_badge")}</span>}
      </div>

      {/* Bias slider */}
      <div className="flex min-w-0 flex-[2_1_16rem] items-center gap-2">
        <button
          type="button"
          aria-label={t("logit_bias_decrease_token", { id: entry.tokenId })}
          disabled={disabled || stale}
          onClick={() => onUpdate({ ...entry, bias: Math.max(-100, entry.bias - 10) })}
          className="shrink-0 rounded border border-border bg-s3 px-1.5 py-0.5 text-[calc(var(--ui-fs)-4px)] text-t3 transition-colors hover:border-accent hover:text-accent-t disabled:pointer-events-none"
        >
          −
        </button>
        <Slider
          appearance="field"
          min={-100}
          max={100}
          step={1}
          value={entry.bias}
          formatValue={(value) => `${value > 0 ? "+" : ""}${value}`}
          valueClassName={biasColor}
          disabled={disabled || stale}
          onValueChange={(value) => onUpdate({ ...entry, bias: Math.round(value) })}
          aria-label={`${t("logit_bias_label")} #${entry.tokenId}`}
          className="min-w-0 flex-1"
        />
        <button
          type="button"
          aria-label={t("logit_bias_increase_token", { id: entry.tokenId })}
          disabled={disabled || stale}
          onClick={() => onUpdate({ ...entry, bias: Math.min(100, entry.bias + 10) })}
          className="shrink-0 rounded border border-border bg-s3 px-1.5 py-0.5 text-[calc(var(--ui-fs)-4px)] text-t3 transition-colors hover:border-accent hover:text-accent-t disabled:pointer-events-none"
        >
          +
        </button>

        {/* Quick ban button */}
        {entry.bias !== -100 && (
          <CustomTooltip content={t("logit_bias_ban_token", { id: entry.tokenId })}>
            <button
              type="button"
              aria-label={t("logit_bias_ban_token", { id: entry.tokenId })}
              disabled={disabled || stale}
              onClick={() => onUpdate({ ...entry, bias: -100 })}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded border border-danger/30 bg-danger/10 text-[calc(var(--ui-fs)-4px)] text-danger transition-colors hover:bg-danger/20 disabled:pointer-events-none"
            >
              <Ic.ban />
            </button>
          </CustomTooltip>
        )}

        {/* Remove */}
        <button
          type="button"
          aria-label={t("logit_bias_remove_token", { id: entry.tokenId })}
          disabled={disabled}
          onClick={onRemove}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center text-t3 transition-colors hover:text-danger disabled:pointer-events-none"
        >
          <Ic.close />
        </button>
      </div>
    </div>
  );
}

// ── Main Component ─────────────────────────────────────────────────

export function LogitBiasPanel({ entries, onChange, disabled, supported, model }: LogitBiasPanelProps) {
  const { t } = useT();
  const [textInput, setTextInput] = useState("");
  const [manualId, setManualId] = useState("");
  const [loading, setLoading] = useState(false);

  const addEntries = useCallback(
    (newTokens: Array<{ id: number; text: string }>, sourceText: string, defaultBias = -100) => {
      const currentModel = model || undefined;
      const existing = new Set(entries.filter((e) => e.model === currentModel).map((e) => e.tokenId));
      const toAdd = newTokens
        .filter((tok) => !existing.has(tok.id))
        .map((tok) => ({ tokenId: tok.id, bias: defaultBias, text: tok.text, sourceText, model: currentModel }));
      if (toAdd.length > 0) onChange([...entries, ...toAdd]);
    },
    [entries, model, onChange],
  );

  const handleTokenize = useCallback(async () => {
    if (!textInput.trim()) return;
    setLoading(true);
    try {
      const resp = await apiFetch("/api/tokenize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: textInput, model: model || undefined }),
      });
      if (!resp.ok) throw new Error("Tokenization failed");
      const data = await resp.json() as { tokens: Array<{ id: number; text: string }> };
      addEntries(data.tokens, textInput);
      setTextInput("");
    } catch {
      // Silently fail — could add toast later
    } finally {
      setLoading(false);
    }
  }, [textInput, model, addEntries]);

  const handleManualAdd = useCallback(() => {
    const id = parseInt(manualId.trim(), 10);
    if (isNaN(id)) return;
    const currentModel = model || undefined;
    const existing = new Set(entries.filter((e) => e.model === currentModel).map((e) => e.tokenId));
    if (existing.has(id)) return;
    onChange([...entries, { tokenId: id, bias: -100, model: currentModel }]);
    setManualId("");
  }, [manualId, model, entries, onChange]);

  const updateEntry = useCallback(
    (index: number, updated: LogitBiasEntry) => {
      const next = [...entries];
      next[index] = updated;
      onChange(next);
    },
    [entries, onChange],
  );

  const removeEntry = useCallback(
    (index: number) => {
      const next = [...entries];
      next.splice(index, 1);
      onChange(next);
    },
    [entries, onChange],
  );

  // Soft-disable for unsupported providers
  if (!supported) {
    return (
      <div className="mt-4">
        <div className="mb-[7px] flex items-center gap-1.5">
          <label className="font-ui text-[calc(var(--ui-fs)-3px)] font-medium uppercase tracking-[0.06em] text-t3">
            {t("logit_bias_label")}
          </label>
          <CustomTooltip content={t("logit_bias_tooltip")} side="right">
            <span className="cursor-help font-ui text-[calc(var(--ui-fs)-4px)] text-t3/60">?</span>
          </CustomTooltip>
        </div>
        <div className="rounded-lg border border-border bg-s2 px-3 py-4 text-center">
          <div className="font-ui text-[calc(var(--ui-fs)-2px)] text-t3">
            {t("logit_bias_unsupported")}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={cn("mt-4", disabled && "opacity-40")}>
      <div className="mb-[7px] flex items-center gap-1.5">
        <label className="font-ui text-[calc(var(--ui-fs)-3px)] font-medium uppercase tracking-[0.06em] text-t3">
          {t("logit_bias_label")}
        </label>
        <CustomTooltip content={t("logit_bias_tooltip")} side="right">
          <span className="cursor-help font-ui text-[calc(var(--ui-fs)-4px)] text-t3/60">?</span>
        </CustomTooltip>
      </div>

      {/* Tokenize input */}
      <div className="flex gap-2">
        <TextInput
          className="flex-1"
          value={textInput}
          onChange={(e) => setTextInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") void handleTokenize(); }}
          placeholder={t("logit_bias_tokenize_placeholder")}
          disabled={disabled || loading}
        />
        <button
          type="button"
          onClick={() => void handleTokenize()}
          disabled={disabled || loading || !textInput.trim()}
          className={cn(
            "h-[38px] shrink-0 rounded-md border px-3 font-ui text-[calc(var(--ui-fs)-2px)] font-medium transition-colors",
            loading || !textInput.trim()
              ? "border-border bg-s3 text-t3 cursor-not-allowed"
              : "border-accent bg-accent/10 text-accent-t hover:bg-accent/20",
          )}
        >
          {loading ? "…" : t("logit_bias_tokenize_btn")}
        </button>
      </div>

      {/* Manual token ID input */}
      <div className="mt-2 flex gap-2">
        <TextInput
          mono
          className="flex-1"
          inputMode="numeric"
          value={manualId}
          onChange={(e) => setManualId(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") handleManualAdd(); }}
          placeholder={t("logit_bias_manual_placeholder")}
          disabled={disabled}
        />
        <button
          type="button"
          onClick={handleManualAdd}
          disabled={disabled || !manualId.trim()}
          className={cn(
            "h-[30px] shrink-0 rounded-md border border-border px-2 font-ui text-[calc(var(--ui-fs)-3px)] text-t3 transition-colors",
            !manualId.trim() ? "cursor-not-allowed" : "hover:border-accent hover:text-accent-t",
          )}
        >
          +
        </button>
      </div>

      {/* Token entries */}
      {entries.length > 0 && (
        <div className="mt-3 space-y-1.5">
          {entries.map((entry, i) => {
            const stale = Boolean(model && entry.model !== model);
            return (
              <BiasRow
                key={`${entry.model ?? "legacy"}:${entry.tokenId}`}
                entry={entry}
                onUpdate={(e) => updateEntry(i, e)}
                onRemove={() => removeEntry(i)}
                disabled={disabled}
                stale={stale}
              />
            );
          })}
        </div>
      )}

      {entries.length === 0 && (
        <div className="mt-2 font-ui text-[calc(var(--ui-fs)-3px)] text-t3/60">
          {t("logit_bias_empty_hint")}
        </div>
      )}
    </div>
  );
}
