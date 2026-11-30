import { useEffect, useRef, useState } from "react";
import type { ImageDescriptionMode, ImageDescriptionSelection, ImageDescriptionSetting } from "@vibe-tavern/domain";
import { IMAGE_DESCRIPTION_MODE, IMAGE_DESCRIPTION_MODE_DEFAULT } from "@vibe-tavern/domain";
import { patchUiSettingsAction, useBootstrapStore } from "../../stores/api-actions/bootstrap-actions.js";
import { useProviderDataStore } from "../../stores/provider-data-store.js";
import { useModalStore } from "../../stores/modal-store.js";
import { useT } from "../../i18n/context.js";
import type Resources from "../../i18n/resources.js";
import { lblCls } from "../../lib/field-tokens.js";
import { normalizeProviderModel } from "../../lib/provider-model-capabilities.js";
import { registerSettingsSection, SETTINGS_SECTION } from "../../lib/settings-section-registry.js";
import { ProviderVisionModelSelector } from "./provider/provider-vision-model-selector.js";
import { ConfirmCloseModal } from "../shared/confirm-close-modal.js";
import { DropdownSelect } from "../shared/DropdownSelect.js";
import { Icons } from "../shared/icons.js";
import { MasterDetailFooter } from "../shared/MasterDetailModal.js";
import { SAVED_DISPLAY_MS, SaveButton } from "../shared/SaveBar.js";
import { SegmentedControl } from "../shared/SegmentedControl.js";
import { SettingsSectionFooter, useSettingsSectionClose, useSettingsSectionDirty, useSettingsSectionLeaveGuard } from "./settings-section-lifecycle.js";

/** The three owner-approved modes in display order; the first save's default
 *  is `IMAGE_DESCRIPTION_MODE_DEFAULT` (Only when needed). */
const MODE_ROWS: Array<{ mode: ImageDescriptionMode; labelKey: keyof Resources["en"]; hintKey: keyof Resources["en"] }> = [
  { mode: IMAGE_DESCRIPTION_MODE.whenNeeded, labelKey: "settings_images_mode_when_needed", hintKey: "settings_images_mode_when_needed_hint" },
  { mode: IMAGE_DESCRIPTION_MODE.always, labelKey: "settings_images_mode_always", hintKey: "settings_images_mode_always_hint" },
  { mode: IMAGE_DESCRIPTION_MODE.manualOnly, labelKey: "settings_images_mode_manual_only", hintKey: "settings_images_mode_manual_only_hint" },
];

/** The form's draft: what the next save writes. An empty pair means "no
 *  target chosen" — legacy unset, an explicit clear, and an invalid saved
 *  target all start there (the stored pair stays visible in the status line,
 *  never carried silently into the controls). */
interface ImageDescriptionDraft {
  mode: ImageDescriptionMode;
  providerProfileId: string;
  model: string;
}

/** The draft's starting point for a saved setting: a VALID target carries its
 *  pair into the controls (a mode change alone then saves the same target); a
 *  target the known data can no longer resolve resets the pair (the status
 *  line keeps naming what was saved); an explicit clear keeps only its mode;
 *  legacy unset invents nothing and starts at the default mode. */
function draftFrom(setting: ImageDescriptionSetting, targetValid: boolean): ImageDescriptionDraft {
  if (!setting) return { mode: IMAGE_DESCRIPTION_MODE_DEFAULT, providerProfileId: "", model: "" };
  const target = setting.target;
  if (!target || !targetValid) return { mode: setting.mode, providerProfileId: "", model: "" };
  return { mode: setting.mode, providerProfileId: target.providerProfileId, model: target.model };
}

export function ImageDescriptionSettingsSection() {
  const { t } = useT();
  const close = useSettingsSectionClose();
  // One data source each: the persisted setting lives only in
  // BootstrapData.uiSettings, the profiles and their cached model catalogs
  // only in the provider data store — this section only renders them.
  const savedSetting = useBootstrapStore((state) => state.data?.uiSettings.imageDescriptionSetting ?? null);
  const profiles = useProviderDataStore((state) => state.profiles);
  // The saved target resolved against the known data — the same eligibility
  // facts the save's server validation applies; one derivation feeds both the
  // status line and the draft's starting pair.
  const savedTarget = savedSetting?.target ?? null;
  const savedProfile = savedTarget ? profiles.find((profile) => profile.id === savedTarget.providerProfileId) ?? null : null;
  const savedTargetValid = Boolean(savedProfile && savedTarget && savedProfile.cachedModels?.models.some((model) => model.id === savedTarget.model));
  const [draft, setDraft] = useState<ImageDescriptionDraft>(() => draftFrom(savedSetting, savedTargetValid));
  const [dirty, setDirty] = useState(false);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved">("idle");
  const [error, setError] = useState<string | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const leave = useRef<(() => void) | null>(null);
  // Re-derive the draft only when the SAVED VALUE changes (unrelated uiSettings
  // patches replace the whole record, so this is value-keyed, not
  // reference-keyed), and never while the change is this section's own save.
  const settingKey = JSON.stringify(savedSetting);
  const derivedFrom = useRef(settingKey);
  // Deliberately keyed on the setting VALUE only (unrelated uiSettings patches
  // replace the whole record — this derive is value-keyed, not
  // reference-keyed, and a profile-list refresh must never wipe a dirty draft).
  useEffect(() => {
    if (derivedFrom.current === settingKey) return;
    derivedFrom.current = settingKey;
    setDraft(draftFrom(savedSetting, savedTargetValid));
    setDirty(false);
    setError(null);
  }, [settingKey]);
  useEffect(() => {
    if (saveState !== "saved") return;
    const timer = window.setTimeout(() => setSaveState("idle"), SAVED_DISPLAY_MS);
    return () => window.clearTimeout(timer);
  }, [saveState]);

  const updateDraft = (patch: Partial<ImageDescriptionDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
    setDirty(true);
    setSaveState("idle");
    setError(null);
  };
  // A model belongs to its profile: switching profiles always resets it, so a
  // partial cross-profile pair can never be drafted (nor saved — the server
  // would reject it, but the draft never offers it).
  const onProviderChange = (providerProfileId: string) => updateDraft({ providerProfileId, model: "" });

  const save = async () => {
    if (saveState === "saving" || !dirty) return;
    if (!draft.providerProfileId || !draft.model) return;
    const selection: ImageDescriptionSelection = { mode: draft.mode, target: { providerProfileId: draft.providerProfileId, model: draft.model } };
    setSaveState("saving");
    try {
      await patchUiSettingsAction({ imageDescriptionSetting: selection });
      setDirty(false);
      setError(null);
      setSaveState("saved");
    } catch (cause) {
      setSaveState("idle");
      setError(cause instanceof Error && cause.message ? cause.message : t("settings_images_save_failed"));
    }
  };
  const clearTarget = async () => {
    if (saveState === "saving") return;
    const selection: ImageDescriptionSelection = { mode: draft.mode, target: null };
    setSaveState("saving");
    try {
      await patchUiSettingsAction({ imageDescriptionSetting: selection });
      setDirty(false);
      setError(null);
      setSaveState("saved");
    } catch (cause) {
      setSaveState("idle");
      setError(cause instanceof Error && cause.message ? cause.message : t("settings_images_save_failed"));
    }
  };

  // The dirty-draft guard is the host's single leave gate (modal close, the
  // phone Back and section switches all route through it).
  const requestLeave = (next: () => void) => {
    if (dirty) { leave.current = next; setConfirmClose(true); }
    else next();
  };
  useSettingsSectionLeaveGuard(requestLeave);
  useSettingsSectionDirty(dirty);

  // ── Saved-state status: the four states render distinctly. ──
  const savedModelLabel = savedProfile && savedTarget
    ? savedProfile.cachedModels?.models.find((model) => model.id === savedTarget.model)?.label ?? savedTarget.model
    : null;
  let statusLine: { text: string; danger: boolean };
  if (savedSetting === null) {
    statusLine = { text: t("settings_images_status_legacy"), danger: false };
  } else if (savedTarget === null) {
    statusLine = { text: t("settings_images_status_cleared"), danger: false };
  } else if (savedTargetValid) {
    statusLine = { text: t("settings_images_status_target", { provider: savedProfile?.name ?? "", model: savedModelLabel ?? "" }), danger: false };
  } else {
    statusLine = {
      text: t("settings_images_status_invalid", { provider: savedProfile ? savedProfile.name : t("settings_images_provider_missing"), model: savedTarget.model }),
      danger: true,
    };
  }

  // ── Draft controls ──
  const selectedProfile = draft.providerProfileId ? profiles.find((profile) => profile.id === draft.providerProfileId) ?? null : null;
  // The vision-model options are the selected profile's cached models; the
  // vision subset itself is derived inside the shared selector. The selector
  // only mounts when the cache actually carries a vision-capable model — its
  // custom-ID fallback (shown for an empty subset) would invite ids the
  // server must reject, so the established refresh hint renders instead.
  const hasVisionOptions = Boolean(selectedProfile?.cachedModels?.models.some((model) => model.capabilities?.vision));
  const cachedOptions = (selectedProfile?.cachedModels?.models ?? []).map(normalizeProviderModel);
  const activeModeRow = MODE_ROWS.find((row) => row.mode === draft.mode) ?? MODE_ROWS[0];
  const clearIsNoop = savedSetting !== null && savedSetting.target === null && savedSetting.mode === draft.mode && !dirty;

  return <section aria-label={t("settings_section_images")} className="space-y-6">
    <div>
      <div className="mb-3 font-ui text-[calc(var(--ui-fs)-3px)] font-semibold uppercase tracking-[0.05em] text-t1">{t("settings_images_block")}</div>
      <p className="mb-3 font-ui text-[calc(var(--ui-fs)-3px)] text-t3">{t("settings_images_subtitle")}</p>
      <p className={statusLine.danger
        ? "font-ui text-[calc(var(--ui-fs)-2px)] text-danger"
        : "font-ui text-[calc(var(--ui-fs)-2px)] text-t2"}>
        {statusLine.text}
      </p>
    </div>
    <div className="space-y-4">
      <div>
        <label className={lblCls}>{t("settings_images_provider")}</label>
        <DropdownSelect
          value={draft.providerProfileId}
          options={profiles.map((profile) => ({ id: profile.id, label: profile.name, detail: profile.endpoint }))}
          placeholder={t("settings_images_provider_placeholder")}
          onChange={onProviderChange}
        />
      </div>
      <div>
        {selectedProfile && hasVisionOptions ? (
          <ProviderVisionModelSelector
            value={draft.model}
            onChange={(model) => updateDraft({ model })}
            options={cachedOptions}
            fetching={false}
            fetchError={null}
          />
        ) : (
          <p className="font-ui text-[calc(var(--ui-fs)-3px)] text-t3">
            {selectedProfile ? t("refresh_models_vision_hint") : t("settings_images_model_pick_provider_hint")}
          </p>
        )}
      </div>
      <div>
        <SegmentedControl
          value={draft.mode}
          ariaLabel={t("settings_images_mode_label")}
          mobileSelect
          options={MODE_ROWS.map((row) => ({ value: row.mode, label: t(row.labelKey) }))}
          onChange={(mode) => updateDraft({ mode })}
        />
        <p className="mt-2 font-ui text-[calc(var(--ui-fs)-3px)] text-t3">{t(activeModeRow.hintKey)}</p>
      </div>
    </div>
    {error && <div role="alert" className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 font-ui text-[calc(var(--ui-fs)-2px)] text-danger">{error}</div>}
    <SettingsSectionFooter>
      <MasterDetailFooter
        actions={[{ icon: <Icons.Close />, label: t("settings_images_clear"), disabled: saveState === "saving" || clearIsNoop, onClick: () => void clearTarget() }]}
        right={<SaveButton dirty={dirty} saveState={saveState} disabled={!draft.providerProfileId || !draft.model} label={t("save")} onClick={() => void save()} />}
      />
    </SettingsSectionFooter>
    {confirmClose && <ConfirmCloseModal onConfirm={() => { const next = leave.current; leave.current = null; setConfirmClose(false); next?.(); }} onCancel={() => { leave.current = null; setConfirmClose(false); }} />}
  </section>;
}

export function openImageDescriptionSettings(): void {
  useModalStore.getState().openSettings(SETTINGS_SECTION.images);
}

export function registerImageDescriptionSettingsSection(): () => void {
  return registerSettingsSection({
    id: SETTINGS_SECTION.images,
    icon: <Icons.Images />,
    labelKey: "settings_section_images",
    render: () => <ImageDescriptionSettingsSection />,
  });
}
