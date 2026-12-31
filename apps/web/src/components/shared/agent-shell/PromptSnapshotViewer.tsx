/**
 * Dedicated modal viewer for saved Sidechat prompt snapshots.
 *
 * Separate from `AttachmentTextViewer` (which previews ordinary sent-file
 * summaries unchanged):
 * - `<preset_structure>` snapshots display the frozen authored canvas (mode,
 *   merge setting, groups, placement depths, enabled/disabled state, dynamic
 *   placeholders, and verbatim literal macros/tags) with analysis-only framing.
 * - Legacy `<rp_prompt>` snapshots display outer-envelope blocks and reference
 *   markers separately from preset structure, with explicit 0-based branch
 *   numbering for history references, distinct lore titles, separate role and
 *   placement labels, and zero inferred positions for intervening blocks.
 * - Unrecognized or malformed snapshots fall back safely to exact raw text.
 * - A separate Raw tab and Copy raw button expose `text` byte-for-byte intact.
 */
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { cn } from "../../../lib/cn.js";
import { copyText } from "../../../lib/clipboard.js";
import { useIsMobile } from "../../../hooks/use-mobile.js";
import { useT } from "../../../i18n/context.js";
import { Icons } from "../icons.js";
import { Modal } from "../Modal.js";
import { modalPanelCls } from "../modal-helpers.js";
import { ScrollArea } from "../scroll-area.js";
import { SegmentedControl } from "../SegmentedControl.js";
import {
  parsePromptSnapshot,
  type ParsedPresetStructureSnapshot,
  type ParsedRpPromptSnapshot,
  type PresetStructureDepth,
  type PresetStructureItem,
  type PresetStructureZone,
  type RpPromptBlockItem,
  type RpPromptKnownItem,
} from "./prompt-snapshot-parser.js";

type SnapshotViewMode = "structured" | "raw";

const COMPACT_ACTION_CLS =
  "flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-s3 px-2.5 font-ui text-[calc(var(--ui-fs)-3px)] text-t2 transition-colors hover:bg-s2 hover:text-t1 disabled:cursor-not-allowed disabled:opacity-45";

const BADGE_CLS =
  "inline-flex items-center rounded-[5px] border border-border bg-s3 px-2 py-0.5 font-ui text-[calc(var(--ui-fs)-4px)] text-t2";

const MUTED_BADGE_CLS =
  "inline-flex items-center rounded-[5px] border border-border bg-s2 px-2 py-0.5 font-ui text-[calc(var(--ui-fs)-4px)] text-t3";

const WARN_BADGE_CLS =
  "inline-flex items-center rounded-[5px] border border-danger/40 bg-danger-dim px-2 py-0.5 font-ui text-[calc(var(--ui-fs)-4px)] text-danger-text";

function roleLabel(role: string, t: ReturnType<typeof useT>["t"]): string {
  switch (role) {
    case "system":
      return t("prompt_attachment_role_system");
    case "user":
      return t("prompt_attachment_role_user");
    case "assistant":
      return t("prompt_attachment_role_assistant");
    case "tool":
      return t("prompt_attachment_role_tool");
    case "dynamic":
      return t("prompt_attachment_role_dynamic");
    default:
      return role;
  }
}

function zoneLabel(zone: PresetStructureZone, t: ReturnType<typeof useT>["t"]): string {
  switch (zone) {
    case "before_chat":
      return t("prompt_attachment_zone_before_chat");
    case "chat_history":
      return t("prompt_attachment_zone_chat_history");
    case "in_chat":
      return t("prompt_attachment_zone_in_chat");
    case "after_chat":
      return t("prompt_attachment_zone_after_chat");
  }
}

function placementDepthLabel(depth: number, t: ReturnType<typeof useT>["t"]): string {
  if (depth === 0) return t("prompt_attachment_depth_after_history");
  if (depth === 1) return t("prompt_attachment_depth_before_last");
  return t("prompt_attachment_depth_before_n", { depth });
}

function presetDepthLabel(depth: PresetStructureDepth, t: ReturnType<typeof useT>["t"]): string | null {
  if (depth === null) return null;
  if (depth === "character_setting") return t("prompt_attachment_depth_character_setting");
  return placementDepthLabel(depth, t);
}

function sourceLabel(source: string, t: ReturnType<typeof useT>["t"]): string {
  switch (source) {
    case "character":
      return t("prompt_attachment_layer_character");
    case "character_media":
      return t("prompt_attachment_source_character_media");
    case "persona":
      return t("prompt_attachment_layer_persona");
    case "persona_media":
      return t("prompt_attachment_source_persona_media");
    case "lore":
      return t("prompt_attachment_layer_lore");
    case "history":
      return t("prompt_attachment_layer_history");
    case "summary":
      return t("prompt_attachment_layer_summary");
    case "chat":
      return t("prompt_attachment_source_chat");
    default:
      return source;
  }
}

function knownLayerLabel(layer: string, t: ReturnType<typeof useT>["t"]): string {
  switch (layer) {
    case "character":
      return t("prompt_attachment_layer_character");
    case "persona":
      return t("prompt_attachment_layer_persona");
    case "lore":
      return t("prompt_attachment_layer_lore");
    case "summary":
      return t("prompt_attachment_layer_summary");
    case "objective":
      return t("prompt_attachment_layer_objective");
    case "scene":
      return t("prompt_attachment_layer_scene");
    case "history":
      return t("prompt_attachment_layer_history");
    default:
      return layer;
  }
}

function PresetStructureBody({ snapshot }: { snapshot: ParsedPresetStructureSnapshot }) {
  const { t } = useT();
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={BADGE_CLS}>
          {t(snapshot.mode === "advanced" ? "prompt_attachment_mode_advanced" : "prompt_attachment_mode_simple")}
        </span>
        <span className={BADGE_CLS}>
          {t(
            snapshot.mergeConsecutiveRoles
              ? "prompt_attachment_merge_enabled"
              : "prompt_attachment_merge_disabled",
          )}
        </span>
        {snapshot.mode === "simple" && snapshot.configuredMergeConsecutiveRoles === false && (
          <span className={MUTED_BADGE_CLS}>{t("prompt_attachment_merge_configured_off")}</span>
        )}
      </div>
      <p className="rounded-lg border border-border bg-s2 px-3 py-2 font-ui text-[calc(var(--ui-fs)-2px)] leading-[1.45] text-t3">
        {t("prompt_attachment_preset_notice")}
      </p>
      {snapshot.groups.map((group, groupIndex) => {
        const depthText = presetDepthLabel(group.depth, t);
        return (
          <section
            key={`${group.zone}-${group.depth ?? "none"}-${groupIndex}`}
            className="flex flex-col gap-2 rounded-lg border border-border bg-s2/50 p-3"
          >
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="font-ui text-[calc(var(--ui-fs)-2px)] font-medium text-t1">
                {zoneLabel(group.zone, t)}
              </h3>
              {depthText !== null && <span className={MUTED_BADGE_CLS}>{depthText}</span>}
            </div>
            <div className="flex flex-col gap-2">
              {group.items.map((item, itemIndex) => (
                <PresetItemCard key={`${item.id}-${itemIndex}`} item={item} />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function PresetItemCard({ item }: { item: PresetStructureItem }) {
  const { t } = useT();
  const inactive = !item.enabled;
  return (
    <div
      data-testid={item.entryType === "slot" ? "prompt-snapshot-slot" : "prompt-snapshot-block"}
      className={cn(
        "flex flex-col gap-1.5 rounded-md border p-2.5",
        inactive ? "border-border bg-s2/40 opacity-80" : "border-border2 bg-surface",
      )}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={MUTED_BADGE_CLS}>{t("prompt_attachment_group_order", { order: item.order })}</span>
        <span className="min-w-0 break-words font-ui text-[calc(var(--ui-fs)-2px)] font-medium text-t1">
          {item.name}
        </span>
        <span className={MUTED_BADGE_CLS}>
          {t(item.kind === "built_in" ? "prompt_attachment_kind_built_in" : "prompt_attachment_kind_custom")}
        </span>
        <span className={BADGE_CLS}>
          {t("prompt_attachment_role_badge", { role: roleLabel(item.role, t) })}
        </span>
        <span className={inactive ? WARN_BADGE_CLS : BADGE_CLS}>
          {item.enabled
            ? t("prompt_attachment_state_enabled")
            : item.inactiveReason === "simple_mode"
              ? t("prompt_attachment_state_inactive_simple")
              : item.runtimeEnabled === true
                ? t("prompt_attachment_state_disabled_runtime_active")
                : t("prompt_attachment_state_disabled")}
        </span>
        {item.entryType === "slot" && (
          <span className={MUTED_BADGE_CLS}>
            {item.source !== null
              ? t("prompt_attachment_slot_source", { source: sourceLabel(item.source, t) })
              : t("prompt_attachment_slot_dynamic")}
          </span>
        )}
      </div>
      {item.entryType === "slot" ? (
        <p className="font-ui text-[calc(var(--ui-fs)-3px)] text-t3">
          {t("prompt_attachment_slot_placeholder_note")}
        </p>
      ) : item.empty ? (
        <p className="font-ui text-[calc(var(--ui-fs)-3px)] italic text-t3">
          {t("prompt_attachment_block_empty")}
        </p>
      ) : (
        <pre className="m-0 whitespace-pre-wrap break-words select-text rounded border border-border bg-s3/60 px-2.5 py-2 font-mono text-[calc(var(--ui-fs)-2px)] leading-[1.5] text-t2">
          {item.text}
        </pre>
      )}
    </div>
  );
}

function RpPromptKnownCard({ item }: { item: RpPromptKnownItem }) {
  const { t } = useT();
  const hasHistory = item.layers.includes("history");
  const hasLore = item.layers.includes("lore");
  const otherLayers = item.layers.filter((layer) => layer !== "history" && layer !== "lore");
  const parts: string[] = [];
  if (hasHistory) {
    parts.push(
      item.positions !== null
        ? t("prompt_attachment_known_history_positions", { positions: item.positions })
        : t("prompt_attachment_known_history"),
    );
  }
  if (hasLore) {
    parts.push(
      item.entries !== null && item.entries.length > 0
        ? t("prompt_attachment_known_lore_entries", { entries: item.entries })
        : t("prompt_attachment_known_lore"),
    );
  }
  for (const layer of otherLayers) {
    parts.push(t("prompt_attachment_known_generic", { layer: knownLayerLabel(layer, t) }));
  }

  return (
    <div
      data-testid="prompt-snapshot-known"
      className="flex flex-col gap-1 rounded-md border border-dashed border-border2 bg-s2/60 px-3 py-2"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={MUTED_BADGE_CLS}>{t("prompt_attachment_reference_badge")}</span>
        {item.role !== null && (
          <span className={BADGE_CLS}>
            {t("prompt_attachment_role_badge", { role: roleLabel(item.role, t) })}
          </span>
        )}
      </div>
      <div className="flex flex-col gap-0.5 font-ui text-[calc(var(--ui-fs)-2px)] text-t2">
        {parts.map((line, index) => (
          <span key={index} className="break-words">
            {line}
          </span>
        ))}
      </div>
    </div>
  );
}

function RpPromptBlockCard({ item }: { item: RpPromptBlockItem }) {
  const { t } = useT();
  const placement = item.depth !== null ? placementDepthLabel(item.depth, t) : null;
  const historyPosition =
    item.position !== null
      ? t("prompt_attachment_history_position", { position: item.position })
      : item.positions !== null
        ? t("prompt_attachment_history_positions", { positions: item.positions })
        : null;

  return (
    <div
      data-testid="prompt-snapshot-block"
      className="flex flex-col gap-1.5 rounded-md border border-border2 bg-surface p-2.5"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={BADGE_CLS}>
          {t("prompt_attachment_role_badge", { role: roleLabel(item.role, t) })}
        </span>
        {placement !== null && <span className={MUTED_BADGE_CLS}>{placement}</span>}
        {historyPosition !== null && <span className={MUTED_BADGE_CLS}>{historyPosition}</span>}
      </div>
      {item.text === "" ? (
        <p className="font-ui text-[calc(var(--ui-fs)-3px)] italic text-t3">
          {t("prompt_attachment_block_empty")}
        </p>
      ) : (
        <pre className="m-0 whitespace-pre-wrap break-words select-text rounded border border-border bg-s3/60 px-2.5 py-2 font-mono text-[calc(var(--ui-fs)-2px)] leading-[1.5] text-t2">
          {item.text}
        </pre>
      )}
    </div>
  );
}

function RpPromptBody({ snapshot }: { snapshot: ParsedRpPromptSnapshot }) {
  const { t } = useT();
  return (
    <div className="flex flex-col gap-3">
      {snapshot.presetName.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={BADGE_CLS}>
            {t("prompt_attachment_legacy_preset", { name: snapshot.presetName })}
          </span>
        </div>
      )}
      <p className="rounded-lg border border-border bg-s2 px-3 py-2 font-ui text-[calc(var(--ui-fs)-2px)] leading-[1.45] text-t3">
        {t("prompt_attachment_legacy_notice")}
      </p>
      <div className="flex flex-col gap-2">
        {snapshot.items.map((item, index) => {
          if (item.kind === "known") return <RpPromptKnownCard key={index} item={item} />;
          if (item.kind === "block") return <RpPromptBlockCard key={index} item={item} />;
          return (
            <section
              key={index}
              data-testid="prompt-snapshot-merged"
              className="flex flex-col gap-2 rounded-lg border border-border2 bg-s2/40 p-2.5"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className={MUTED_BADGE_CLS}>{t("prompt_attachment_merged_badge")}</span>
                <span className={BADGE_CLS}>
                  {t("prompt_attachment_role_badge", { role: roleLabel(item.role, t) })}
                </span>
              </div>
              <div className="flex flex-col gap-2">
                {item.children.map((child, childIndex) =>
                  child.kind === "known" ? (
                    <RpPromptKnownCard key={childIndex} item={child} />
                  ) : (
                    <RpPromptBlockCard key={childIndex} item={child} />
                  ),
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

export function PromptSnapshotViewer({
  open,
  onClose,
  name,
  text,
}: {
  open: boolean;
  onClose: () => void;
  name: string;
  text: string;
}) {
  const { t } = useT();
  const isMobile = useIsMobile();
  const parsed = useMemo(() => parsePromptSnapshot(text), [text]);
  const [viewMode, setViewMode] = useState<SnapshotViewMode>("structured");

  useEffect(() => {
    if (open) setViewMode("structured");
  }, [open]);

  const caption =
    parsed.kind === "preset_structure"
      ? t("prompt_attachment_caption_preset_structure")
      : parsed.kind === "rp_prompt"
        ? t("prompt_attachment_caption_legacy")
        : t("prompt_attachment_caption_raw");

  const handleCopyRaw = () => {
    void copyText(text).then((result) => {
      if (result.ok) {
        toast.success(t("copied"));
        return;
      }
      toast.error(
        t(result.error === "unsupported" ? "prompt_attachment_copy_unsupported" : "prompt_attachment_copy_failed"),
      );
    });
  };

  const showingRaw = parsed.kind === "raw" || viewMode === "raw";

  return (
    <Modal open={open} onClose={onClose} title={name}>
      <div
        className={cn(
          modalPanelCls,
          isMobile
            ? "flex h-full max-h-full w-full flex-col rounded-none border-0 p-4"
            : "flex max-h-[85dvh] w-[min(760px,calc(100vw-32px))] flex-col p-5",
        )}
      >
        <div className="mb-3 flex items-start gap-3">
          <h2 className="min-w-0 flex-1 break-words font-ui text-[calc(var(--ui-fs)+2px)] font-medium text-t1">
            {name}
          </h2>
          <button
            type="button"
            aria-label={t("close")}
            className={cn(
              "flex shrink-0 cursor-pointer items-center justify-center rounded-md text-t3 transition-colors hover:bg-s2 hover:text-t1",
              isMobile ? "h-11 w-11 -m-2" : "h-7 w-7",
            )}
            onClick={onClose}
          >
            <Icons.Close />
          </button>
        </div>
        <p className="mb-3 break-words font-ui text-[calc(var(--ui-fs)-2px)] text-t3">{caption}</p>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          {parsed.kind !== "raw" ? (
            <SegmentedControl<SnapshotViewMode>
              compact
              ariaLabel={t("prompt_attachment_view_mode")}
              value={viewMode}
              onChange={setViewMode}
              options={[
                { value: "structured", label: t("prompt_attachment_tab_structured") },
                { value: "raw", label: t("prompt_attachment_tab_raw") },
              ]}
            />
          ) : (
            <span />
          )}
          <button
            type="button"
            data-testid="prompt-attachment-copy-raw"
            disabled={text.length === 0}
            className={cn(COMPACT_ACTION_CLS, isMobile ? "h-9" : "h-7")}
            onClick={handleCopyRaw}
          >
            <Icons.Copy />
            <span>{t("prompt_attachment_copy_raw")}</span>
          </button>
        </div>

        {showingRaw ? (
          <div className="flex min-h-0 flex-1 flex-col gap-2">
            {parsed.kind === "raw" && !parsed.empty && (
              <p
                role="status"
                className="rounded-lg border border-border bg-s2 px-3 py-2 font-ui text-[calc(var(--ui-fs)-2px)] text-t3"
              >
                {t("prompt_attachment_fallback_notice")}
              </p>
            )}
            {parsed.kind === "raw" && parsed.empty ? (
              <p className="rounded-lg border border-border bg-s2 px-3 py-3 font-ui text-[calc(var(--ui-fs)-2px)] italic text-t3">
                {t("prompt_attachment_empty")}
              </p>
            ) : (
              <ScrollArea
                scrollbarSize="thin"
                data-testid="prompt-attachment-raw-scroll"
                contentClassName="whitespace-pre-wrap break-words select-text font-mono text-[calc(var(--ui-fs)-2px)] leading-[1.5] text-t2"
              >
                {text}
              </ScrollArea>
            )}
          </div>
        ) : (
          <ScrollArea
            scrollbarSize="thin"
            data-testid="prompt-attachment-structured-scroll"
            contentClassName="pb-1 pr-1"
          >
            {parsed.kind === "preset_structure" ? (
              <PresetStructureBody snapshot={parsed} />
            ) : (
              <RpPromptBody snapshot={parsed} />
            )}
          </ScrollArea>
        )}
      </div>
    </Modal>
  );
}
