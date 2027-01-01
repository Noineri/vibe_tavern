/**
 * LorebookEditor — characterization tests.
 *
 * Safety net for LOREBOOK_EDITOR_GOD_OBJECT_AUDIT Step 2, which extracts a
 * `useLorebookEditorState` controller hook (data + navigation concerns) out of
 * this 1138-line component. These tests pin the OBSERVABLE behaviors that the
 * extraction must preserve, so a regression (dropped setter, stale-closure
 * ref, wrong effect dep array) fails loudly instead of silently shipping:
 *
 *   - view-transition: pick view is the default; clicking a card navigates to
 *     the list view (handlePick, the 260ms transition chain);
 *   - data-loading: the list view loads lorebooks (listAllLorebooks for scope
 *     "all"; listLorebooks(scope, ownerId) otherwise); switching scope re-fetches;
 *   - entry-loading: selecting an entry loads its lorebook's entries;
 *   - autosave: editing a field debounces (1s) a single updateLoreEntry with
 *     exactly the dirty field, then clears dirty (form.formState.dirtyFields / isDirty).
 *
 * Runner: bun:test with scoped happy-dom cleanup. Module mocks preserve every
 * unmodified real export because they are process-global within the test process.
 *
 * Heavy subtrees (LoreEntryEditor, LorebookAccordion, LorebookImportModal,
 * useScriptPanel) are stubbed to lightweight components that fire the parent's
 * REAL callbacks — this isolates the parent's state logic (the extraction
 * target), not the children's rendering. The stubbed LoreEntryEditor writes
 * directly to the lifted RHF form, and the stubbed LorebookAccordion calls
 * `onEntryClick`, so the autosave + entry-loading contracts exercise the
 * genuine code paths.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { brandId, type ChatBranchId, type ChatId } from "@vibe-tavern/domain";
import { wireChatListItem, wireLorebook, wireLoreEntry, wirePromptPreview } from "../../../../test/wire-fixtures.js";
import { useDomEnv } from "../../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../../test/i18n-context-seam.js";
import type { ReactNode } from "react";
import { mocked } from "../../../../test/mock-utils.js";
import type { AppCharacterEntry, LoreEntryRecord, LorebookRecord, PersonaRecord } from "../../../api/types.js";

useDomEnv();
const { act, fireEvent, render, waitFor } = await import("@testing-library/react");

// ── Module-boundary mocks ─────────────────────────────────────────────────

const realSonner = await import("sonner");
const realTooltip = await import("../../shared/Tooltip.js");
const realLorebookImportModal = await import("./LorebookImportModal.js");
const realScriptEditor = await import("./ScriptEditor.js");
const realReactHookForm = await import("react-hook-form");
const realLoreEntryEditor = await import("./LoreEntryEditor.js");
const realLorebookAccordion = await import("./LorebookAccordion.js");
const realSnapshotStore = await import("../../../stores/snapshot-store.js");
const realBootstrapActions = await import("../../../stores/api-actions/bootstrap-actions.js");
const realLorebookApi = await import("../../../api/lorebook-api.js");

const toastSuccess = mock();
const toastError = mock();
const toastInfo = mock();
const toastWarning = mock();
const listAllLorebooks = mock(realLorebookApi.listAllLorebooks);
const listParticipatingLorebooks = mock(realLorebookApi.listParticipatingLorebooks);
const listLorebooks = mock(realLorebookApi.listLorebooks);
const listLoreEntries = mock(realLorebookApi.listLoreEntries);
const getLorebookLinks = mock(realLorebookApi.getLorebookLinks);
const updateLorebookMeta = mock(realLorebookApi.updateLorebookMeta);
const updateLoreEntry = mock(realLorebookApi.updateLoreEntry);
const createLoreEntry = mock(realLorebookApi.createLoreEntry);
const exportLorebookSt = mock(realLorebookApi.exportLorebookSt);

// Identity i18n — assertion strings match the i18n keys verbatim.
installI18nContextSeam();

// sonner toasts — stubbed so the duplicate test can assert success feedback
// fires (the whole point of the toast: the duplicate must not be silent).
mock.module("sonner", () => ({
  ...realSonner,
  toast: {
    ...realSonner.toast,
    success: toastSuccess,
    error: toastError,
    info: toastInfo,
    warning: toastWarning,
  },
}));

// CustomTooltip needs a Radix TooltipProvider context irrelevant here;
// passthrough children, drop the `content` prop (labels not needed via tooltip).
mock.module("../../shared/Tooltip.js", () => ({
  ...realTooltip,
  CustomTooltip: ({ children }: { children: ReactNode }) => children,
  TooltipProvider: ({ children }: { children: ReactNode }) => children,
}));

// Heavy modal — irrelevant to the parent's state; render nothing.
mock.module("./LorebookImportModal.js", () => ({
  ...realLorebookImportModal,
  LorebookImportModal: () => null,
}));

// Script panel — isolate from the scripts concern entirely. Provides every
// member LorebookEditor reads off `scriptPanel`.
mock.module("./ScriptEditor.js", () => ({
  ...realScriptEditor,
  useScriptPanel: () => ({
    modals: null,
    scriptListContent: null,
    scriptPlaceholderPanel: null,
    ownerOptions: [],
    nameSearch: "",
    setNameSearch: () => {},
    setActiveScriptId: () => {},
    handleAdd: () => {},
    handleAddDice: () => {},
    handleImportOpen: () => {},
  }),
}));

// Entry editor — stub to a single field that writes to the lifted RHF form
// (the autosave entry point: every real field binds via register /
// ControlledField, so the stub mimics that by writing directly to the form it
// receives through <FormProvider>). The real LoreEntryEditor pulls Radix
// popovers / TokenCounter / AiAssistantModal — irrelevant to the parent's
// dirty+debounce logic and too heavy for happy-dom. The factory closes over
// the real React Hook Form export captured before module registration.
mock.module("./LoreEntryEditor.js", () => {
  const { useFormContext } = realReactHookForm;
  return {
    ...realLoreEntryEditor,
    LoreEntryEditor: (props: { onDuplicate: () => void }) => {
      const form = useFormContext();
      // Reactive title — lets the duplicate test assert the editor stayed
      // mounted on the COPY (activeEntry resolved) rather than falling through
      // to the script-panel fallback (activeEntry null → stub unmounts).
      const title = form?.watch?.("title") ?? "";
      return (
        <>
          <span data-testid="active-title">{title}</span>
          <input
            data-testid="entry-field"
            onChange={(e) => form?.setValue("title", e.currentTarget.value, { shouldDirty: true })}
          />
          {/* Duplicate trigger — exercises the in-editor entry switch (the
              autosave flush-on-switch invariant), which the accordion entry-click
              path can't reach (the list unmounts on view "editor"). */}
          <button data-testid="duplicate-btn" onClick={props.onDuplicate} />
        </>
      );
    },
  };
});

// Lorebook accordion — stub to a row that (a) renders the lorebook name and
// (b) fires onEntryClick with a fixed entry id, so the parent's entry-loading
// + editor-view logic is exercised for real. NOTE: LorebookEditor binds
// onEntryClick={(entryId) => handleEntryClick(lb.id, entryId)} — the lorebook
// id is CLOSED OVER in the parent; the callback takes ONLY entryId.
mock.module("./LorebookAccordion.js", () => ({
  ...realLorebookAccordion,
  LorebookAccordion: (props: {
    lorebook: { id: string; name: string; includeNames: boolean; characterStrategy: number };
    onEntryClick: (entryId: string) => void;
    onExport: () => void;
    onUpdateMeta: (body: { includeNames?: boolean; characterStrategy?: number }) => void;
  }) => (
    <div data-testid="lb-accordion">
      <span data-testid="lb-name">{props.lorebook.name}</span>
      <output data-testid="lb-settings">{`${props.lorebook.includeNames}:${props.lorebook.characterStrategy}`}</output>
      <button
        data-testid="entry-click"
        onClick={() => props.onEntryClick("entry-1")}
      />
      <button data-testid="export-lorebook" onClick={props.onExport} />
      <button
        data-testid="update-book-settings"
        onClick={() => props.onUpdateMeta({ includeNames: false, characterStrategy: 2 })}
      />
    </div>
  ),
}));

let testCharacters: AppCharacterEntry[] = [];
let testPersonas: PersonaRecord[] = [];

mock.module("../../../stores/snapshot-store.js", () => ({
  ...realSnapshotStore,
  useAllCharacters: () => testCharacters,
}));

mock.module("../../../stores/api-actions/bootstrap-actions.js", () => ({
  ...realBootstrapActions,
  useBootstrapStore: (selector: (state: { personas: PersonaRecord[]; data: object }) => unknown) =>
    selector({ personas: testPersonas, data: {} }),
}));

// lorebook-api — override the lorebook/entry functions the parent calls;
// spread the real module so every other re-export stays intact for any
// transitive consumer. Tests bind the concrete native mocks directly.
mock.module("../../../api/lorebook-api.js", () => ({
	...realLorebookApi,
	listAllLorebooks,
	listParticipatingLorebooks,
	listLorebooks,
	listLoreEntries,
	getLorebookLinks,
	updateLorebookMeta,
	updateLoreEntry,
	createLoreEntry,
	exportLorebookSt,
}));

let LorebookEditor: typeof import("./LorebookEditor.js").LorebookEditor;
let readWorldLoreFilters: typeof import("./use-lorebook-editor-state.js").readWorldLoreFilters;
let writeWorldLoreFilters: typeof import("./use-lorebook-editor-state.js").writeWorldLoreFilters;
let useContextPreviewStore: typeof import("../../../stores/context-preview-store.js").useContextPreviewStore;
let useSnapshotStore: typeof import("../../../stores/snapshot-store.js").useSnapshotStore;
const originalFetch = globalThis.fetch;
let originalPreviewEntries: Record<string, import("../../../stores/context-preview-store.js").ContextPreviewEntry> = {};
let originalSnapshotState: ReturnType<typeof realSnapshotStore.useSnapshotStore.getState>;
beforeAll(async () => {
  ({ LorebookEditor } = await import("./LorebookEditor.js"));
  ({ readWorldLoreFilters, writeWorldLoreFilters } = await import("./use-lorebook-editor-state.js"));
  ({ useContextPreviewStore } = await import("../../../stores/context-preview-store.js"));
  ({ useSnapshotStore } = await import("../../../stores/snapshot-store.js"));
  originalPreviewEntries = useContextPreviewStore.getState().entries;
  originalSnapshotState = useSnapshotStore.getState();
});
afterAll(() => {
  globalThis.fetch = originalFetch;
  if (useContextPreviewStore) useContextPreviewStore.setState({ entries: originalPreviewEntries });
  if (useSnapshotStore && originalSnapshotState) useSnapshotStore.setState(originalSnapshotState, true);
});

// ── Fixtures ───────────────────────────────────────────────────────────

const LB_ID = "lb-1";
const ENTRY_ID = "entry-1";
const CHARACTER_ID = "char-1";

function makeLorebook(over: Partial<LorebookRecord> = {}): LorebookRecord {
  return {
    ...wireLorebook(),
    id: LB_ID,
    name: "Bestiary",
    description: "",
    scopeType: "entity",
    characterId: CHARACTER_ID,
    personaId: null,
    chatId: null,
    scanDepth: 4,
    tokenBudget: 2048,
    tokenBudgetPercent: null,
    recursiveScanning: false,
    useGroupScoring: false,
    enabled: true,
    ...over,
  };
}

function makeEntry(over: Partial<LoreEntryRecord> = {}): LoreEntryRecord {
  return {
    ...wireLoreEntry(),
    id: ENTRY_ID,
    lorebookId: LB_ID,
    title: "Goblin",
    content: "",
    keys: [],
    secondaryKeys: [],
    logic: "AND_ANY",
    position: "before_char",
    depth: 4,
    priority: 10,
    stickyWindow: 0,
    cooldownWindow: 0,
    minChatMessages: 0,
    enabled: true,
    constant: false,
    probability: 100,
    ignoreBudget: false,
    role: "system",
    groupName: "",
    groupWeight: 100,
    prioritizeInclusion: false,
    useGroupScoring: false,
    excludeRecursion: false,
    preventRecursion: false,
    delayUntilRecursion: false,
    recursionLevel: 0,
    scanDepthOverride: null,
    caseSensitive: false,
    matchWholeWords: false,
    characterFilter: [],
    characterFilterExclude: false,
    matchSources: [],
    sortOrder: 0,
    ...over,
  };
}

/** Set the viewport width (the inline useIsMobile reads window.innerWidth). */
function setViewport(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: width,
    writable: true,
  });
}

/**
 * Ensure sessionStorage is functional. Native web storage can leave both
 * Storage globals as undefined getters; LorebookEditor reads/writes
 * sessionStorage for the sticky tab, so guard it here.
 */
function ensureSessionStorage(): void {
  if (typeof window.sessionStorage?.getItem === "function") return;
  const store = new Map<string, string>();
  Object.defineProperty(window, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => { store.clear(); },
      key: (i: number) => Array.from(store.keys())[i] ?? null,
      get length() { return store.size; },
    },
  });
}

/** Render + navigate pick → list (click the Lorebooks card; handlePick runs). */
async function renderAtList(props?: { characterId?: string; chatId?: string | null; personaId?: string | null }) {
  const utils = render(
    <LorebookEditor
      characterId={props?.characterId ?? CHARACTER_ID}
      chatId={props?.chatId ?? null}
      personaId={props?.personaId ?? null}
    />,
  );
  // Pick view → click the Lorebooks card → the exit animation's
  // onAnimationEnd (lbFadeOut) advances the event-driven phase machine to
  // view "list", which fires the load effect (listAllLorebooks). happy-dom
  // does not run CSS animations, so drive onAnimationEnd explicitly.
  fireEvent.click(utils.getByText("lorebooks_card_title"));
  fireEvent.animationEnd(utils.getByText("lorebooks_card_title"));
  await waitFor(() => expect(listAllLorebooks).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(utils.getAllByTestId("lb-name").length).toBeGreaterThan(0));
  return utils;
}

// ── Tests ──────────────────────────────────────────────────────────────

describe("LorebookEditor (characterization)", () => {
  beforeEach(() => {
    mock.clearAllMocks();
    ensureSessionStorage();
    sessionStorage.clear();
    setViewport(1024); // desktop by default
    testCharacters = [];
    testPersonas = [];

    mocked(listAllLorebooks).mockResolvedValue([makeLorebook()]);
    mocked(listParticipatingLorebooks).mockResolvedValue([makeLorebook()]);
    mocked(listLorebooks).mockResolvedValue([makeLorebook()]);
    mocked(listLoreEntries).mockResolvedValue([makeEntry()]);
    mocked(getLorebookLinks).mockResolvedValue([]);
    mocked(updateLorebookMeta).mockResolvedValue(makeLorebook());
    mocked(updateLoreEntry).mockResolvedValue(makeEntry());
    mocked(exportLorebookSt).mockResolvedValue({ data: { entries: {} }, warnings: [] });
  });

  it("view-transition: pick view is the default — renders both cards, no list", () => {
    const { getByText } = render(
      <LorebookEditor characterId={CHARACTER_ID} chatId={null} personaId={null} />,
    );
    // Both cards present (identity-t mock → i18n keys verbatim).
    expect(getByText("lorebooks_card_title")).toBeTruthy();
    expect(getByText("scripts_card_title")).toBeTruthy();
    // Pick view renders NO accordion list.
    expect(document.querySelector('[data-testid="lb-accordion"]')).toBeNull();
    // And the load effect does not fire while still on the pick view.
    expect(listAllLorebooks).not.toHaveBeenCalled();
  });

  it("data-loading: clicking the Lorebooks card navigates to list and loads all lorebooks", async () => {
    const { getByTestId } = await renderAtList();
    // scope defaults to "all" → the dedicated listAllLorebooks endpoint is used.
    expect(listAllLorebooks).toHaveBeenCalledTimes(1);
    expect(listLorebooks).not.toHaveBeenCalled();
    // The loaded lorebook drives the accordion list.
    expect(getByTestId("lb-name").textContent).toBe("Bestiary");
  });

  it("CNR-8o: the lorebook list rides the thin lane; the padding scrolls with the rows", async () => {
    const utils = await renderAtList();
    // The list lane is the thin ScrollArea containing the accordion rows
    // (desktop: the WorldLore list body — the scope/merge sidebar rides
    // its own surfaces, not this scroller).
    const lanes = [...utils.container.querySelectorAll<HTMLElement>("[data-scroll-area]")];
    const listLane = lanes.find((l) => l.querySelector('[data-testid="lb-name"]'));
    if (!listLane) throw new Error("lorebook list lane missing");
    expect(listLane.getAttribute("data-scroll-area")).toBe("thin");
    // Desktop padding (the old inline 20px 24px, now classes) rides the
    // content element — it scrolls with the rows exactly as the old
    // scrollport padding did; the lane keeps the flex-1 role the div had.
    const content = listLane.querySelector("[data-scroll-content]");
    expect(content?.classList.contains("px-6")).toBe(true);
    expect(content?.classList.contains("py-5")).toBe(true);
    expect(listLane.classList.contains("flex-1")).toBe(true);
  });

  it("data-loading: switching scope re-fetches via listLorebooks(scope, ownerId)", async () => {
    // Mobile viewport so the scope chip bar renders its labels (the desktop
    // scope column shows only icons — labels live in the tooltip `content`).
    setViewport(375);
    const { getByText } = await renderAtList();

    // Sidebar contract: «Current» follows the all overview; the character/
    // persona split remains absent (scope_char stays a live key only for the
    // LinkBindingPopover target-type section labels, not the scope list).
    expect(getByText("scope_all")).toBeTruthy();
    expect(getByText("scope_current")).toBeTruthy();
    expect(getByText("scope_global")).toBeTruthy();
    expect(getByText("scope_entity")).toBeTruthy();
    expect(getByText("scope_chat")).toBeTruthy();
    expect(() => getByText("scope_char")).toThrow();
    expect(() => getByText("scope_persona")).toThrow();

    fireEvent.click(getByText("scope_entity"));

    await waitFor(() => {
      // The "Bound" tab is a BROWSE filter — every entity-home book
      // regardless of owner, so no ownerId is sent (symmetric with Global).
      // The old contract resolved an owner from context (character here),
      // which hid the other owner kind's books — the owner view lives in
      // the character/persona build sidebars, not this tab.
      expect(listLorebooks).toHaveBeenCalledWith("entity", undefined);
    });
  });

  it("data-loading: Current uses the backend participation query", async () => {
    setViewport(375);
    const { getByText } = await renderAtList({ chatId: "chat-current" });

    fireEvent.click(getByText("scope_current"));

    await waitFor(() => {
      expect(listParticipatingLorebooks).toHaveBeenCalledWith("chat-current");
    });
  });

  it("data-loading: the entity scope browse ignores a persona context (no owner hijack)", async () => {
    setViewport(375);
    const { getByText } = await renderAtList({ personaId: "persona-9" });

    fireEvent.click(getByText("scope_entity"));

    await waitFor(() => {
      // Regression pin (owner-reported 2026-09-09): with a persona context
      // active, the Bound tab used to query entity+persona-9 — the tab then
      // showed ONLY persona-owned books and character-bound ones (e.g. a
      // book bound to the chat character) became unreachable outside "All".
      // Browse semantics: the persona context must NOT leak into the query.
      expect(listLorebooks).toHaveBeenCalledWith("entity", undefined);
    });
  });

  it("lists and filters Bound lorebooks by a linked-only owner", async () => {
    testCharacters = [{
      id: CHARACTER_ID,
      name: "Owner Character",
      subtitle: "",
      tags: [],
      avatarAssetId: null,
      avatarFullAssetId: null,
      avatarCropJson: null,
      avatarExt: null,
      avatarFullExt: null,
      updatedAt: "",
    }];
    setViewport(375);
    mocked(listLorebooks).mockResolvedValue([
      makeLorebook({ id: "owner-book", name: "Owner book", characterId: null, personaId: null }),
      makeLorebook({ id: "other-book", name: "Other book", characterId: null, personaId: null }),
    ]);
    mocked(getLorebookLinks).mockImplementation(async (id) => id === "owner-book"
      ? [{ lorebookId: id, targetType: "character" as const, targetId: CHARACTER_ID }]
      : []);
    const { getByText, getByTestId, queryAllByTestId } = await renderAtList();

    fireEvent.click(getByText("scope_entity"));
    await waitFor(() => expect(listLorebooks).toHaveBeenCalledWith("entity", undefined));
    await act(async () => {
      setViewport(1024);
      window.dispatchEvent(new Event("resize"));
    });

    await waitFor(() => expect(getByTestId("lorebook-owner-desktop")).toBeTruthy());
    fireEvent.click(getByTestId("lorebook-owner-desktop"));
    fireEvent.click(getByText("Owner Character"));

    await waitFor(() => expect(queryAllByTestId("lb-name")).toHaveLength(1));
    expect(queryAllByTestId("lb-name")[0]?.textContent).toBe("Owner book");
  });

  it("lists exactly unbound entity-scoped lorebooks", async () => {
    setViewport(375);
    mocked(listLorebooks).mockResolvedValue([
      makeLorebook({ id: "linked-book", name: "Linked book", characterId: null, personaId: null }),
      makeLorebook({ id: "unbound-book", name: "Unbound book", characterId: null, personaId: null }),
      makeLorebook({ id: "global-book", name: "Global book", scopeType: "global", characterId: null, personaId: null }),
    ]);
    mocked(getLorebookLinks).mockImplementation(async (id) => id === "linked-book"
      ? [{ lorebookId: id, targetType: "character" as const, targetId: CHARACTER_ID }]
      : []);
    const { getByText, getByTestId, queryAllByTestId } = await renderAtList();

    fireEvent.click(getByText("scope_entity"));
    await act(async () => {
      setViewport(1024);
      window.dispatchEvent(new Event("resize"));
    });

    await waitFor(() => expect(getByTestId("lorebook-owner-desktop")).toBeTruthy());
    fireEvent.click(getByTestId("lorebook-owner-desktop"));
    fireEvent.click(getByText("lore_owner_unbound"));

    await waitFor(() => expect(queryAllByTestId("lb-name")).toHaveLength(1));
    expect(queryAllByTestId("lb-name")[0]?.textContent).toBe("Unbound book");
  });

  it("filters the current list by lorebook name", async () => {
    mocked(listAllLorebooks).mockResolvedValue([
      makeLorebook({ id: "lb-bestiary", name: "Bestiary" }),
      makeLorebook({ id: "lb-tavern", name: "Tavern rules" }),
    ]);
    const { getByTestId, queryAllByTestId } = await renderAtList();

    fireEvent.change(getByTestId("lorebook-name-search"), { target: { value: "tavern" } });

    await waitFor(() => expect(queryAllByTestId("lb-name")).toHaveLength(1));
    expect(queryAllByTestId("lb-name")[0]?.textContent).toBe("Tavern rules");
  });

  it("export starts the download and surfaces the chat-off compatibility warning", async () => {
    const { getByTestId } = await renderAtList();
    mocked(exportLorebookSt).mockResolvedValue({
      data: { entries: {} },
      warnings: [{ kind: "chat_off_entry", entryTitle: "Description only" }],
    });

    fireEvent.click(getByTestId("export-lorebook"));

    await waitFor(() => {
      expect(exportLorebookSt).toHaveBeenCalledWith(LB_ID);
      expect(toastWarning).toHaveBeenCalledWith("lore_export_chat_disabled_warning");
    });
  });

  it("round-trips Include Names and Insertion Strategy through editor save and reload", async () => {
    let persisted = makeLorebook({ includeNames: true, characterStrategy: 0 });
    mocked(listAllLorebooks).mockImplementation(async () => [persisted]);
    mocked(updateLorebookMeta).mockImplementation(async (id, patch) => {
      expect(id).toBe(LB_ID);
      persisted = { ...persisted, ...patch };
      return persisted;
    });

    const { getByTestId } = await renderAtList();
    expect(getByTestId("lb-settings").textContent).toBe("true:0");

    fireEvent.click(getByTestId("update-book-settings"));

    await waitFor(() => {
      expect(updateLorebookMeta).toHaveBeenCalledWith(LB_ID, {
        includeNames: false,
        characterStrategy: 2,
      });
    });
    await waitFor(() => expect(getByTestId("lb-settings").textContent).toBe("false:2"));
  });

  it("entry-loading: selecting an entry loads its lorebook's entries via listLoreEntries", async () => {
    const { getByTestId } = await renderAtList();

    fireEvent.click(getByTestId("entry-click"));

    await waitFor(() => {
      // handleEntryClick sets activeLorebookIdForEntry → the entries effect
      // fires listLoreEntries for that lorebook.
      expect(listLoreEntries).toHaveBeenCalledWith(LB_ID);
    });
  });

  it("autosave: a field edit debounces a single updateLoreEntry with the dirty field, then clears dirty", async () => {
    const { getByTestId, container } = await renderAtList();

    // Navigate into the entry editor (handleEntryClick → view "editor").
    fireEvent.click(getByTestId("entry-click"));
    // Entries load → activeEntry resolves → stubbed editor renders.
    // Entries load → activeEntry resolves → form.reset settles — wait for the
    // loaded title, not just the stub mount (under CPU contention a late reset
    // can still land after a bare-mount wait and wipe the edit we're about to make).
    await waitFor(() => expect(getByTestId("active-title").textContent).toBe("Goblin"));

    // The autosave indicator reflects savingState / form.formState.isDirty
    // via a data-state attr (idle | pending | saving | saved | error).
    const indicator = () =>
      container.querySelector('[data-testid="autosave-indicator"]');
    // Before any edit: idle (indicator faded out).
    expect(indicator()?.getAttribute("data-state")).toBe("idle");

    // Edit the field → the stub writes form.setValue("title", …, { shouldDirty: true })
    // (dirty immediately) + the mirror re-arms the 1s debounce.
    fireEvent.change(getByTestId("entry-field"), { target: { value: "Hobgoblin" } });

    // Dirty is observable immediately: form.formState.isDirty → "pending".
    await waitFor(() => {
      expect(indicator()?.getAttribute("data-state")).toBe("pending");
    });

    // After the debounce, flushSave fires updateLoreEntry with exactly the
    // dirty field (not the whole entry) — the partial-dirty contract.
    await waitFor(() => {
      expect(updateLoreEntry).toHaveBeenCalledWith(LB_ID, ENTRY_ID, { title: "Hobgoblin" });
    }, { timeout: 2500 });
    // One edit → exactly one save (the debounce coalesces, no double-fire).
    expect(updateLoreEntry).toHaveBeenCalledTimes(1);

    // Dirty cleared after the flush (form.reset) → indicator leaves "pending".
    await waitFor(() => {
      expect(indicator()?.getAttribute("data-state")).not.toBe("pending");
    });
  });

  it("duplicate: creates a copy, persists the source's pending edit, and opens the copy", async () => {
    // Stateful list mock: the backend doesn't have entry-2 until createLoreEntry
    // succeeds, so listLoreEntries returns [entry-1] before the create and
    // [entry-1, entry-2] after. This pins the real stale-entries failure mode:
    // without the post-create refreshEntries, the copy never enters `entries`,
    // activeEntry resolves to null, and the editor falls through to the script
    // panel (a blank screen until a full page reload) — which the active-title
    // assertion at the end catches.
    let created = false;
    mocked(createLoreEntry).mockImplementation(async (_lb, fields) => {
      created = true;
      return makeEntry({ id: "entry-2", ...(fields as Partial<LoreEntryRecord>) });
    });
    mocked(listLoreEntries).mockImplementation(async () =>
      created
        ? [makeEntry(), makeEntry({ id: "entry-2", title: "Hobgoblin" })]
        : [makeEntry()],
    );
    mocked(updateLoreEntry).mockImplementation(async (_lb, entryId, patch) =>
      makeEntry({ id: entryId, ...(patch as Partial<LoreEntryRecord>) }),
    );
    const { getByTestId, queryByTestId } = await renderAtList();
    fireEvent.click(getByTestId("entry-click")); // load entry-1
    // Same load-settle wait as the autosave test: bare active-title existence
    // passes before the late form.reset lands under load, wiping the edit.
    await waitFor(() => expect(getByTestId("active-title").textContent).toBe("Goblin"));
    // Edit the source entry (arms the 1s debounce).
    fireEvent.change(getByTestId("entry-field"), { target: { value: "Hobgoblin" } });
    // Duplicate — flushes entry-1's edit, refetches (entry-2 now in entries),
    // then creates + selects the copy.
    fireEvent.click(getByTestId("duplicate-btn"));
    // The copy is created from the current (edited) state, minus identity fields.
    await waitFor(() => expect(createLoreEntry).toHaveBeenCalledTimes(1));
    const createCall = mocked(createLoreEntry).mock.calls[0];
    if (createCall === undefined) throw new Error("Expected the duplicate to create an entry");
    const [, fields] = createCall;
    expect(fields.title).toBe("Hobgoblin");
    expect(fields).not.toHaveProperty("id");
    expect(fields).not.toHaveProperty("sortOrder");
    // The source's pending edit was flushed before the switch — not lost.
    await waitFor(() => {
      expect(updateLoreEntry).toHaveBeenCalledWith(LB_ID, "entry-1", { title: "Hobgoblin" });
    });
    // The editor now shows the COPY (activeEntry resolved to entry-2 — not the
    // script-panel fallback). Without the refreshEntries fix activeEntry is
    // null and the stub unmounts, so active-title disappears.
    await waitFor(() => {
      expect(queryByTestId("active-title")).not.toBeNull();
    });
    // Success toast fires — the duplicate is NOT silent (the copy looks
    // identical to the source, so without explicit feedback the user can't
    // tell they're on the copy).
    expect(toastSuccess).toHaveBeenCalledWith("lore_entry_duplicated");
  });
});

describe("LorebookEditor list filters", () => {
  beforeEach(() => {
    mock.clearAllMocks();
    ensureSessionStorage();
    sessionStorage.clear();
    setViewport(375);
    testCharacters = [];
    testPersonas = [];
    mocked(listAllLorebooks).mockResolvedValue([makeLorebook()]);
    mocked(listParticipatingLorebooks).mockResolvedValue([makeLorebook()]);
    mocked(listLorebooks).mockResolvedValue([makeLorebook()]);
    mocked(listLoreEntries).mockResolvedValue([makeEntry()]);
    mocked(getLorebookLinks).mockResolvedValue([]);
  });

  it("remembers a scope and owner separately for each tab", () => {
    writeWorldLoreFilters({
      lorebooks: { scope: "entity", ownerId: "char-1" },
      scripts: { scope: "chat", ownerId: null },
    });

    expect(readWorldLoreFilters()).toEqual({
      lorebooks: { scope: "entity", ownerId: "char-1" },
      scripts: { scope: "chat", ownerId: null },
    });
  });

  it("silently resets a persisted owner that no longer exists", async () => {
    sessionStorage.setItem("vibe-tavern.world-lore-tab", "lorebooks");
    writeWorldLoreFilters({
      lorebooks: { scope: "entity", ownerId: "deleted-owner" },
      scripts: { scope: "all", ownerId: null },
    });

    render(<LorebookEditor characterId={CHARACTER_ID} chatId={null} personaId={null} />);

    await waitFor(() => {
      expect(readWorldLoreFilters().lorebooks.ownerId).toBeNull();
    });
  });

  it("renders the mobile owner chip only in the Bound scope", async () => {
    const { getByText, queryByTestId } = await renderAtList();
    expect(queryByTestId("lorebook-owner-mobile")).toBeNull();

    fireEvent.click(getByText("scope_entity"));
    await waitFor(() => expect(queryByTestId("lorebook-owner-mobile")).not.toBeNull());

    fireEvent.click(getByText("scope_global"));
    await waitFor(() => expect(queryByTestId("lorebook-owner-mobile")).toBeNull());
  });

  it("keeps scripts' mobile owner chip scoped to Bound", async () => {
    const { getByLabelText, getByText, queryByTestId } = await renderAtList();
    fireEvent.click(getByLabelText("scripts_card_title"));

    expect(getByText("scope_current")).toBeTruthy();
    expect(queryByTestId("script-owner-mobile")).toBeNull();

    fireEvent.click(getByText("scope_entity"));
    await waitFor(() => expect(queryByTestId("script-owner-mobile")).not.toBeNull());

    fireEvent.click(getByText("scope_global"));
    await waitFor(() => expect(queryByTestId("script-owner-mobile")).toBeNull());
  });

  it("silently resets a deleted persisted script owner", async () => {
    sessionStorage.setItem("vibe-tavern.world-lore-tab", "scripts");
    writeWorldLoreFilters({
      lorebooks: { scope: "all", ownerId: null },
      scripts: { scope: "entity", ownerId: "deleted-owner" },
    });

    render(<LorebookEditor characterId={CHARACTER_ID} chatId={null} personaId={null} />);

    await waitFor(() => {
      expect(readWorldLoreFilters().scripts.ownerId).toBeNull();
    });
  });
});

describe("LorebookEditor — D3 mobile touch booster", () => {
  beforeEach(() => {
    mock.clearAllMocks();
    ensureSessionStorage();
    sessionStorage.clear();
    testCharacters = [];
    testPersonas = [];
    mocked(listAllLorebooks).mockResolvedValue([makeLorebook()]);
    mocked(listParticipatingLorebooks).mockResolvedValue([makeLorebook()]);
    mocked(listLorebooks).mockResolvedValue([makeLorebook()]);
    mocked(listLoreEntries).mockResolvedValue([makeEntry()]);
    mocked(getLorebookLinks).mockResolvedValue([]);
    mocked(updateLoreEntry).mockResolvedValue(makeEntry());
    setViewport(375); // mobile — the booster class is mobile-only
  });

  it("excludes role=switch from the list-view touch-target booster", async () => {
    // v1.2.1 mobile defect D3: the blanket `[&_button]:min-h-[44px]` booster
    // stretched Toggle tracks (the track IS the button) into 44px orange
    // blobs. happy-dom has no layout engine, so this is a string-level
    // regression pin on the selector: the 44px booster must carry
    // `:not([role=switch])` (the Toggle side of the contract — the root
    // actually having role=switch — is pinned in Toggle.test.tsx).
    const { container } = await renderAtList();
    const candidates = Array.from(container.querySelectorAll('[class*="min-h-"]'));
    const booster = candidates.find((el) =>
      (el as HTMLElement).className.includes("min-h-[44px]"),
    ) as HTMLElement | undefined;
    expect(booster).toBeTruthy();
    expect(booster!.className).toContain(":not([role=switch])");
  });
});

describe("LorebookEditor — bulk book actions (BC-23)", () => {
  interface CapturedBulkCall {
    url: string;
    method: string;
    body: unknown;
  }

  let bulkCalls: CapturedBulkCall[] = [];
  let bulkResponder: (call: CapturedBulkCall) => Promise<Response> | Response = () => {
    throw new Error("bulkResponder not configured");
  };

  function jsonResponse(payload: unknown, status = 200): Response {
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  function makeDone(results: Array<{ id: string; outcome: "applied" | "unchanged" | "already-absent" | "failed"; reason?: "busy" | "constraint" | "internal"; warnings?: Array<"cascaded-children" | "dangling-refs-cleaned"> }>) {
    const counts = { applied: 0, unchanged: 0, alreadyAbsent: 0, failed: 0 };
    for (const item of results) {
      if (item.outcome === "applied") counts.applied += 1;
      else if (item.outcome === "unchanged") counts.unchanged += 1;
      else if (item.outcome === "already-absent") counts.alreadyAbsent += 1;
      else counts.failed += 1;
    }
    return jsonResponse({ status: "done", result: { results, counts } });
  }

  function seedActivePreview(chatId = "chat-active", branchId = "branch-active") {
    useSnapshotStore.setState({
      activeChat: { ...useSnapshotStore.getState().activeChat!, id: brandId<ChatId>(chatId) },
      activeBranch: { ...useSnapshotStore.getState().activeBranch!, id: brandId<ChatBranchId>(branchId) },
    });
    useContextPreviewStore.setState({
      entries: {
        [`${chatId}::${branchId}`]: {
          status: "success",
          preview: wirePromptPreview(10),
          error: null,
        },
      },
    });
  }

  beforeEach(() => {
    mock.clearAllMocks();
    ensureSessionStorage();
    sessionStorage.clear();
    setViewport(1024);
    bulkCalls = [];
    bulkResponder = () => jsonResponse({ status: "conflict", conflict: "scope", detail: "UNEXPECTED" });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      if (url.endsWith("/api/lorebooks/bulk") && method === "POST") {
        const rawBody = typeof init?.body === "string"
          ? init.body
          : input instanceof Request
            ? await input.clone().text()
            : "";
        const call: CapturedBulkCall = {
          url,
          method,
          body: rawBody ? JSON.parse(rawBody) : null,
        };
        bulkCalls.push(call);
        return bulkResponder(call);
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    testCharacters = [
      {
        id: "char-a",
        name: "Elena",
        subtitle: "",
        tags: [],
        avatarAssetId: null,
        avatarFullAssetId: null,
        avatarCropJson: null,
        avatarExt: null,
        avatarFullExt: null,
        updatedAt: "",
      },
      {
        id: "char-b",
        name: "Marcus",
        subtitle: "",
        tags: [],
        avatarAssetId: null,
        avatarFullAssetId: null,
        avatarCropJson: null,
        avatarExt: null,
        avatarFullExt: null,
        updatedAt: "",
      },
    ];
    testPersonas = [];
    useSnapshotStore.setState({
      ...originalSnapshotState,
      chatsById: {
        "chat-1": wireChatListItem({ id: brandId<ChatId>("chat-1"), title: "Tavern Night" }),
      },
    });
    useContextPreviewStore.setState({ entries: {} });
    mocked(listLoreEntries).mockResolvedValue([makeEntry()]);
    mocked(updateLorebookMeta).mockImplementation(async (id, patch) => makeLorebook({ id, ...patch }));
    mocked(updateLoreEntry).mockResolvedValue(makeEntry());
  });

  function makeLibraryFixture() {
    const books: LorebookRecord[] = [
      makeLorebook({ id: "atlas-global", name: "Atlas", scopeType: "global", characterId: null, enabled: true }),
      makeLorebook({ id: "atlas-elena", name: "Atlas", scopeType: "entity", characterId: null, enabled: true }),
      makeLorebook({ id: "atlas-marcus", name: "Atlas", scopeType: "entity", characterId: null, enabled: false }),
      makeLorebook({ id: "atlas-unbound", name: "Atlas", scopeType: "entity", characterId: null, enabled: true }),
      makeLorebook({ id: "chat-lore", name: "Scene Notes", scopeType: "chat", characterId: null, chatId: "chat-1", enabled: true }),
    ];
    const links: Record<string, Array<{ lorebookId: string; targetType: "character" | "persona"; targetId: string }>> = {
      "atlas-elena": [{ lorebookId: "atlas-elena", targetType: "character", targetId: "char-a" }],
      "atlas-marcus": [{ lorebookId: "atlas-marcus", targetType: "character", targetId: "char-b" }],
      "atlas-unbound": [],
    };
    return { books, links };
  }

  it("hides selection controls outside selection mode and shows distinct bindings once entered", async () => {
    const { books, links } = makeLibraryFixture();
    mocked(listAllLorebooks).mockResolvedValue(books);
    mocked(getLorebookLinks).mockImplementation(async (id) => links[id] ?? []);

    const utils = await renderAtList();
    expect(utils.queryByRole("group", { name: "lorebooks_card_title" })).toBeNull();
    expect(utils.queryByTestId("lb-selection-row")).toBeNull();

    fireEvent.click(utils.getByRole("button", { name: "bulk_selection_enter_books_aria" }));

    await waitFor(() => expect(utils.getAllByTestId("lb-selection-row")).toHaveLength(5));
    expect(utils.queryByRole("button", { name: "bulk_selection_enter_books_aria" })).toBeNull();
    expect(utils.queryByTestId("lb-accordion")).toBeNull();
    const toolbar = utils.getByRole("group", { name: "lorebooks_card_title" });
    expect(toolbar.textContent).toContain("bulk_action_enable");
    expect(toolbar.textContent).toContain("bulk_action_disable");
    expect(utils.queryByRole("button", { name: "bulk_action_change_role" })).toBeNull();
    expect(toolbar.textContent).not.toContain("role");

    // Same-name books have distinct accessible names reflecting scope and bindings.
    expect(utils.getByRole("checkbox", { name: "Atlas · scope_global" })).toBeTruthy();
    expect(utils.getByRole("checkbox", { name: "Atlas · Elena" })).toBeTruthy();
    expect(utils.getByRole("checkbox", { name: "Atlas · Marcus" })).toBeTruthy();
    expect(utils.getByRole("checkbox", { name: "Atlas · lore_owner_unbound" })).toBeTruthy();
    expect(utils.getByRole("checkbox", { name: "Scene Notes · bulk_lorebook_binding_chat" })).toBeTruthy();
  });

  it("selects a filtered subset, handles mixed/clear, resets on scope/search change, and never expands on new rows", async () => {
    const { books, links } = makeLibraryFixture();
    let liveBooks = books;
    mocked(listAllLorebooks).mockImplementation(async () => liveBooks);
    mocked(listLorebooks).mockImplementation(async (scope) => liveBooks.filter((b) => b.scopeType === scope));
    mocked(getLorebookLinks).mockImplementation(async (id) => links[id] ?? []);

    const utils = await renderAtList();
    fireEvent.change(utils.getByTestId("lorebook-name-search"), { target: { value: "Atlas" } });
    await waitFor(() => expect(utils.getAllByTestId("lb-name")).toHaveLength(4));

    fireEvent.click(utils.getByRole("button", { name: "bulk_selection_enter_books_aria" }));
    const master = utils.getByRole("checkbox", { name: "bulk_selection_select_all" });
    fireEvent.click(master);
    expect(master.getAttribute("aria-checked")).toBe("true");
    expect(utils.getByRole("button", { name: "bulk_selection_count_clear_aria" }).textContent).toBe("bulk_selection_count");

    // Deselect one copy -> mixed state; clearing clears without exiting selection mode.
    fireEvent.click(utils.getByRole("checkbox", { name: "Atlas · scope_global" }));
    expect(master.getAttribute("aria-checked")).toBe("mixed");

    fireEvent.click(utils.getByRole("button", { name: "bulk_selection_count_clear_aria" }));
    expect(master.getAttribute("aria-checked")).toBe("false");
    expect(utils.queryByRole("group", { name: "lorebooks_card_title" })).not.toBeNull();

    // Select all filtered copies again and open confirm; new row arriving must not expand frozen IDs.
    fireEvent.click(master);
    fireEvent.click(utils.getByRole("button", { name: "delete" }));
    await waitFor(() => expect(utils.getByRole("dialog")).toBeTruthy());

    liveBooks = [...books, makeLorebook({ id: "atlas-new", name: "Atlas", scopeType: "global", characterId: null })];
    // Cancel sends zero bulk requests and leaves all rows intact.
    const dialog = utils.getByRole("dialog");
    const cancelBtn = Array.from(dialog.querySelectorAll("button")).find((b) => b.textContent === "cancel");
    if (!cancelBtn) throw new Error("Cancel button missing");
    fireEvent.click(cancelBtn);
    expect(bulkCalls).toHaveLength(0);
    expect(utils.queryByRole("dialog")).toBeNull();

    // Changing search resets selection.
    fireEvent.change(utils.getByTestId("lorebook-name-search"), { target: { value: "Scene" } });
    await waitFor(() => expect(utils.getAllByTestId("lb-selection-row")).toHaveLength(1));
    expect(master.getAttribute("aria-checked")).toBe("false");
  });

  it("enables and disables only the selected subset via POST /api/lorebooks/bulk and invalidates preview once", async () => {
    const { books, links } = makeLibraryFixture();
    let liveBooks = books;
    mocked(listAllLorebooks).mockImplementation(async () => liveBooks);
    mocked(getLorebookLinks).mockImplementation(async (id) => links[id] ?? []);
    seedActivePreview("chat-p", "branch-p");

    bulkResponder = (call) => {
      const payload = call.body as { action: "enable" | "disable"; lorebookIds: string[]; enabled: boolean };
      liveBooks = liveBooks.map((book) =>
        payload.lorebookIds.includes(book.id) ? { ...book, enabled: payload.enabled } : book,
      );
      return makeDone(payload.lorebookIds.map((id) => ({ id, outcome: "applied" as const })));
    };

    const utils = await renderAtList();
    const initialListCalls = mocked(listAllLorebooks).mock.calls.length;
    fireEvent.click(utils.getByRole("button", { name: "bulk_selection_enter_books_aria" }));
    fireEvent.click(utils.getByRole("checkbox", { name: "Atlas · Elena" }));
    fireEvent.click(utils.getByRole("checkbox", { name: "Atlas · Marcus" }));

    fireEvent.click(utils.getByRole("button", { name: "bulk_action_enable" }));

    await waitFor(() => expect(bulkCalls).toHaveLength(1));
    expect(bulkCalls[0]?.body).toEqual({
      action: "enable",
      lorebookIds: ["atlas-elena", "atlas-marcus"],
      enabled: true,
    });
    await waitFor(() => expect(mocked(listAllLorebooks).mock.calls.length).toBe(initialListCalls + 1));
    expect(useContextPreviewStore.getState().entries["chat-p::branch-p"]).toBeUndefined();
    expect(liveBooks.find((b) => b.id === "atlas-marcus")?.enabled).toBe(true);
    expect(liveBooks.find((b) => b.id === "atlas-global")?.enabled).toBe(true);

    // Disable only Marcus; Elena and global remain enabled.
    fireEvent.click(utils.getByRole("checkbox", { name: "Atlas · Marcus" }));
    fireEvent.click(utils.getByRole("button", { name: "bulk_action_disable" }));
    await waitFor(() => expect(bulkCalls).toHaveLength(2));
    expect(bulkCalls[1]?.body).toEqual({
      action: "disable",
      lorebookIds: ["atlas-marcus"],
      enabled: false,
    });
    await waitFor(() => expect(liveBooks.find((b) => b.id === "atlas-marcus")?.enabled).toBe(false));
    expect(liveBooks.find((b) => b.id === "atlas-elena")?.enabled).toBe(true);
  });

  it("deletes only confirmed copies, preserves global/hidden rows and unrelated editor, and surfaces warnings", async () => {
    const { books, links } = makeLibraryFixture();
    let liveBooks = books;
    mocked(listAllLorebooks).mockImplementation(async () => liveBooks);
    mocked(getLorebookLinks).mockImplementation(async (id) => links[id] ?? []);
    mocked(listLorebooks).mockImplementation(async (scope) => liveBooks.filter((b) => b.scopeType === scope));
    mocked(listLoreEntries).mockImplementation(async (bookId) => [makeEntry({ id: `entry-${bookId}`, lorebookId: bookId, title: "Entry" })]);
    seedActivePreview("chat-p", "branch-p");

    bulkResponder = (call) => {
      const payload = call.body as { action: "delete"; lorebookIds: string[] };
      liveBooks = liveBooks.filter((book) => !payload.lorebookIds.includes(book.id));
      return makeDone(
        payload.lorebookIds.map((id) => ({
          id,
          outcome: "applied" as const,
          warnings: ["cascaded-children" as const, "dangling-refs-cleaned" as const],
        })),
      );
    };

    const utils = await renderAtList();
    // Open an entry inside the surviving global book, then return to list.
    // Deleting the bound copies must NOT disturb the surviving book's cached entries.
    fireEvent.click(utils.getAllByTestId("entry-click")[0]!);
    await waitFor(() => expect(listLoreEntries).toHaveBeenCalledWith("atlas-global"));
    const backToList = utils.container.querySelector(".flex.h-8.w-8.cursor-pointer");
    if (!backToList) throw new Error("Editor back button missing");
    fireEvent.click(backToList);

    // Filter to Bound + Elena, enter selection, select all, and delete.
    setViewport(375);
    await act(async () => {
      window.dispatchEvent(new Event("resize"));
    });
    fireEvent.click(utils.getByText("scope_entity"));
    await waitFor(() => expect(listLorebooks).toHaveBeenCalledWith("entity", undefined));
    setViewport(1024);
    await act(async () => {
      window.dispatchEvent(new Event("resize"));
    });
    await waitFor(() => expect(utils.getByTestId("lorebook-owner-desktop")).toBeTruthy());
    fireEvent.click(utils.getByTestId("lorebook-owner-desktop"));
    fireEvent.click(utils.getByText("Elena"));
    await waitFor(() => expect(utils.getAllByTestId("lb-name")).toHaveLength(1));

    fireEvent.click(utils.getByRole("button", { name: "bulk_selection_enter_books_aria" }));
    fireEvent.click(utils.getByRole("checkbox", { name: "bulk_selection_select_all" }));
    fireEvent.click(utils.getByRole("button", { name: "delete" }));
    const dialog = await utils.findByRole("dialog");
    expect(dialog.textContent).toContain("Atlas · Elena");
    expect(dialog.textContent).toContain("bulk_confirm_delete_lorebooks_consequence");
    const confirmBtn = Array.from(dialog.querySelectorAll("button")).find((b) => b.className.includes("bg-danger"));
    if (!confirmBtn) throw new Error("Confirm button missing");
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(bulkCalls).toHaveLength(1));
    expect(bulkCalls[0]?.body).toEqual({
      action: "delete",
      lorebookIds: ["atlas-elena"],
    });
    await waitFor(() => expect(liveBooks.some((b) => b.id === "atlas-elena")).toBe(false));
    expect(liveBooks.some((b) => b.id === "atlas-global")).toBe(true);
    expect(liveBooks.some((b) => b.id === "atlas-marcus")).toBe(true);
    expect(liveBooks.some((b) => b.id === "atlas-unbound")).toBe(true);
    expect(liveBooks.some((b) => b.id === "chat-lore")).toBe(true);
    expect(useContextPreviewStore.getState().entries["chat-p::branch-p"]).toBeUndefined();
    expect(toastWarning).toHaveBeenCalledWith("bulk_warning_cascaded_children bulk_warning_dangling_refs_cleaned");
    expect(updateLoreEntry).not.toHaveBeenCalled();
  });

  it("never renders raw conflict detail and keeps unsubmitted IDs selected on scope conflict", async () => {
    const { books, links } = makeLibraryFixture();
    mocked(listAllLorebooks).mockResolvedValue(books);
    mocked(getLorebookLinks).mockImplementation(async (id) => links[id] ?? []);
    bulkResponder = () =>
      jsonResponse({
        status: "conflict",
        conflict: "scope",
        detail: "RAW_DIAG_ID_DO_NOT_SHOW",
      });

    const utils = await renderAtList();
    fireEvent.click(utils.getByRole("button", { name: "bulk_selection_enter_books_aria" }));
    fireEvent.click(utils.getByRole("checkbox", { name: "Atlas · Elena" }));
    fireEvent.click(utils.getByRole("button", { name: "bulk_action_disable" }));

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("bulk_conflict_scope"));
    const allErrorArgs = mocked(toastError).mock.calls.flat().join(" ");
    expect(allErrorArgs).not.toContain("RAW_DIAG_ID_DO_NOT_SHOW");
    expect(utils.getByRole("checkbox", { name: "Atlas · Elena" }).getAttribute("aria-checked")).toBe("true");
  });

  it("rereads once without auto-retry on ambiguous response and keeps unresolved items selected", async () => {
    const { books, links } = makeLibraryFixture();
    mocked(listAllLorebooks).mockResolvedValue(books);
    mocked(getLorebookLinks).mockImplementation(async (id) => links[id] ?? []);
    seedActivePreview("chat-p", "branch-p");
    bulkResponder = () => {
      throw new Error("connection reset");
    };

    const utils = await renderAtList();
    const initialListCalls = mocked(listAllLorebooks).mock.calls.length;
    fireEvent.click(utils.getByRole("button", { name: "bulk_selection_enter_books_aria" }));
    fireEvent.click(utils.getByRole("checkbox", { name: "Atlas · Elena" }));
    fireEvent.click(utils.getByRole("button", { name: "bulk_action_disable" }));

    await waitFor(() => expect(toastWarning).toHaveBeenCalledWith("bulk_result_ambiguous"));
    expect(bulkCalls).toHaveLength(1);
    expect(mocked(listAllLorebooks).mock.calls.length).toBe(initialListCalls + 1);
    expect(useContextPreviewStore.getState().entries["chat-p::branch-p"]).toBeUndefined();
    expect(utils.getByRole("checkbox", { name: "Atlas · Elena" }).getAttribute("aria-checked")).toBe("true");
  });

  it("toggles row enabled switch independently of selection and exits cleanly on tab switch", async () => {
    const { books, links } = makeLibraryFixture();
    mocked(listAllLorebooks).mockResolvedValue(books);
    mocked(getLorebookLinks).mockImplementation(async (id) => links[id] ?? []);

    const utils = await renderAtList();
    fireEvent.click(utils.getByRole("button", { name: "bulk_selection_enter_books_aria" }));
    const marcusRowSwitch = utils.getAllByRole("switch")[2]!;
    fireEvent.click(marcusRowSwitch);

    await waitFor(() => expect(updateLorebookMeta).toHaveBeenCalledWith("atlas-marcus", { enabled: true }));
    expect(utils.getByRole("checkbox", { name: "Atlas · Marcus" }).getAttribute("aria-checked")).toBe("false");

    // Switching to scripts hides the Select button and exits selection mode.
    fireEvent.click(utils.getByRole("button", { name: "scripts_card_title" }));
    expect(utils.queryByRole("button", { name: "bulk_selection_enter_books_aria" })).toBeNull();
    expect(utils.queryByRole("group", { name: "lorebooks_card_title" })).toBeNull();
  });

  it("discards a stale in-flight bulk completion after changing scope", async () => {
    const { books, links } = makeLibraryFixture();
    mocked(listAllLorebooks).mockResolvedValue(books);
    mocked(listLorebooks).mockImplementation(async (scope) => books.filter((b) => b.scopeType === scope));
    mocked(getLorebookLinks).mockImplementation(async (id) => links[id] ?? []);

    let releaseBulk!: (res: Response) => void;
    bulkResponder = () =>
      new Promise<Response>((resolve) => {
        releaseBulk = resolve;
      });

    setViewport(375);
    const utils = await renderAtList();
    fireEvent.click(utils.getByRole("button", { name: "bulk_selection_enter_books_aria" }));
    fireEvent.click(utils.getByRole("checkbox", { name: "Atlas · Elena" }));
    fireEvent.click(utils.getByRole("button", { name: "bulk_action_disable" }));
    await waitFor(() => expect(bulkCalls).toHaveLength(1));

    // Switch scope while the request is parked (chip precedes row binding label).
    fireEvent.click(utils.getAllByText("scope_global")[0]!);
    await waitFor(() => expect(listLorebooks).toHaveBeenCalledWith("global", undefined));
    const listAllCallsBeforeResolve = mocked(listAllLorebooks).mock.calls.length;

    await act(async () => {
      releaseBulk(makeDone([{ id: "atlas-elena", outcome: "applied" }]));
    });

    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
    expect(mocked(listAllLorebooks).mock.calls.length).toBe(listAllCallsBeforeResolve);
  });

  it("uses compact controls on narrow mobile viewports", async () => {
    const { books, links } = makeLibraryFixture();
    mocked(listAllLorebooks).mockResolvedValue(books);
    mocked(getLorebookLinks).mockImplementation(async (id) => links[id] ?? []);
    setViewport(375);

    const utils = await renderAtList();
    const selectBtn = utils.getByRole("button", { name: "bulk_selection_enter_books_aria" });
    expect(selectBtn.textContent).toBe("");
    fireEvent.click(selectBtn);

    const master = utils.getByRole("checkbox", { name: "bulk_selection_select_all" });
    expect(master.textContent).toBe("bulk_selection_all");
  });

  it("caps delete preview details at 4 items and reports remaining count", async () => {
    const { books, links } = makeLibraryFixture();
    mocked(listAllLorebooks).mockResolvedValue(books);
    mocked(getLorebookLinks).mockImplementation(async (id) => links[id] ?? []);

    const utils = await renderAtList();
    fireEvent.click(utils.getByRole("button", { name: "bulk_selection_enter_books_aria" }));
    fireEvent.click(utils.getByRole("checkbox", { name: "bulk_selection_select_all" }));
    fireEvent.click(utils.getByRole("button", { name: "delete" }));

    const dialog = await utils.findByRole("dialog");
    expect(dialog.textContent).toContain("bulk_confirm_more_items");
    expect(dialog.querySelectorAll("ul li")).toHaveLength(5);
  });
});
