/**
 * CTX-L3 — CoauthorLoreReview DOM tests.
 *
 * Pins the structured lore review surface: lorebook metadata (name, scope
 * badge, entry count), nested entry rendering (title, content, key chips,
 * constant badge), per-item toggle callbacks, and the parent-dependency
 * invariant at the INTERACTION layer — an entry checkbox is disabled (cannot
 * toggle) when its parent lorebook is deselected, mirroring the Apply-time
 * enforcement in selectLoreBundle. The component is prop-driven and pure (no
 * store, no i18n import — labels arrive as props), so no mocking is needed.
 */
import { beforeAll, describe, it, expect, mock } from "bun:test";
import { useDomEnv } from "../../../test/dom-env.js";
import type { CoauthorLoreReviewLabels } from "./CoauthorLoreReview.js";
import type { CoauthorLoreBundle } from "@vibe-tavern/api-contracts";

useDomEnv();

let render: typeof import("@testing-library/react").render;
let fireEvent: typeof import("@testing-library/react").fireEvent;

let TooltipProvider: typeof import("../shared/Tooltip.js").TooltipProvider;
let CoauthorLoreReview: typeof import("./CoauthorLoreReview.js").CoauthorLoreReview;

beforeAll(async () => {
	({ render, fireEvent } = await import("@testing-library/react"));
	({ TooltipProvider } = await import("../shared/Tooltip.js"));
	({ CoauthorLoreReview } = await import("./CoauthorLoreReview.js"));
});

const labels: CoauthorLoreReviewLabels = {
	title: "Proposed lore",
	lorebook: "Lorebook",
	keys: "Keys",
	secondaryKeys: "Alt",
	entryTitle: "Title",
	entryContent: "Content",
	lorebookName: "Name",
	lorebookDescription: "Description",
	constant: "always-on",
	editing: "editing",
	existingLorebook: "Existing lorebook",
	entriesOne: "entry",
	entriesFew: "entries",
	entriesMany: "entries",
	scopeEntity: "entity",
	scopeGlobal: "global",
	scopeChat: "chat",
	noContent: "No content.",
	valueOn: "On",
	valueOff: "Off",
	valueInherit: "Inherit",
	lorebookSettingLabels: {
		enabled: "Enabled", scanDepth: "Scan Depth", tokenBudget: "Token Budget", tokenBudgetPercent: "Context %", tokenBudgetCap: "Budget Cap",
		recursiveScanning: "Recursive Scanning", useGroupScoring: "Group Scoring", caseSensitive: "Case Sensitive", matchWholeWords: "Match Whole Words",
		maxRecursionSteps: "Max recursion steps", includeNames: "Include Names", minActivations: "Min activations", minActivationsDepthMax: "Depth max for the minimum",
		overflowAlert: "Alert on budget overflow", characterStrategy: "Character Strategy",
	},
	entrySettingLabels: {
		constant: "Constant", position: "Position", depth: "Depth", logic: "Logic", enabled: "Enabled", priority: "Priority", probability: "Probability",
		ignoreBudget: "Ignore Budget", role: "Role", groupName: "Group", groupWeight: "Group Weight", prioritizeInclusion: "Prioritize in Group",
		useGroupScoring: "Group Scoring", excludeRecursion: "Exclude from Recursion", preventRecursion: "Prevent Recursion", delayUntilRecursion: "Delay Until Recursion",
		recursionLevel: "Recursion Level", scanDepthOverride: "Scan Depth Override", caseSensitive: "Case Sensitive", matchWholeWords: "Match Whole Words",
		caseFormsKeys: "Case forms", characterFilter: "Character Filter", characterFilterExclude: "Exclude", matchSources: "Match Sources",
		stickyWindow: "Sticky Window", cooldownWindow: "Cooldown Window", minChatMessages: "Min Chat Messages",
	},
};

function bundle(): CoauthorLoreBundle {
	return {
		lorebooks: [
			{ id: "lb1", name: "World Lore", description: "Setting canon.", scopeType: "global", enabled: true },
			{ id: "lb2", name: "Char Lore", description: "", scopeType: "entity", enabled: true },
		],
		entries: [
			{ id: "e1", lorebookId: "lb1", title: "Eldoria", content: "An ancient city.", keys: ["Eldoria", "city"], secondaryKeys: ["ruins"], constant: false, position: "before_char", depth: 4, enabled: true },
			{ id: "e2", lorebookId: "lb2", title: "Vex's Fear", content: "", keys: ["name"], secondaryKeys: [], constant: true, position: "before_char", depth: 4, enabled: true },
		],
	};
}

function allSelected(b: CoauthorLoreBundle) {
	return {
		selectedLorebookIds: new Set(b.lorebooks.map((lb) => lb.id)),
		selectedEntryIds: new Set(b.entries.map((e) => e.id)),
	};
}

function renderReview(overrides: Partial<Parameters<typeof CoauthorLoreReview>[0]> = {}) {
	const b = bundle();
	const onToggleLorebook = mock();
	const onToggleEntry = mock();
	const props = {
		bundle: b,
		...allSelected(b),
		onToggleLorebook,
		onToggleEntry,
		applying: false,
		labels,
		...overrides,
	};
	const result = render(<TooltipProvider><CoauthorLoreReview {...props} /></TooltipProvider>);
	return { ...result, onToggleLorebook, onToggleEntry, bundle: b };
}

describe("CoauthorLoreReview — rendering (CTX-L3)", () => {
	it("renders each lorebook with name, scope badge, description, and entry count", () => {
		const { getByText } = renderReview();
		expect(getByText("World Lore")).toBeTruthy();
		expect(getByText("Setting canon.")).toBeTruthy();
		expect(getByText("global")).toBeTruthy();
		expect(getByText("Char Lore")).toBeTruthy();
		expect(getByText("entity")).toBeTruthy();
	});

	it("rides the shared thin scroll lane with the flex share on the root (CNR-8p)", () => {
		const { container } = renderReview();
		const lane = container.querySelector('[data-scroll-area="thin"]');
		expect(lane).toBeTruthy();
		expect((lane as HTMLElement).className).toContain("flex-1");
		// Book/entry cards ride inside the lane's viewport; the gap-2 rhythm
		// + px-3 py-2 padding scroll with the cards on the content element.
		expect(lane!.querySelector("[data-scroll-viewport]")?.textContent).toContain("World Lore");
	});

	it("renders entry title, content, primary + secondary key chips, and the constant badge", () => {
		const { getAllByText, getByText } = renderReview();
		// Entry e1 — title "Eldoria" appears both as the entry title AND as a primary
		// key chip, so it resolves to multiple elements; assert both render.
		expect(getAllByText("Eldoria")).toHaveLength(2);
		expect(getByText("An ancient city.")).toBeTruthy();
		expect(getByText("ruins")).toBeTruthy(); // secondary chip
		// Entry e2 — constant badge (no content → noContent label; no secondary chips).
		expect(getByText("Vex's Fear")).toBeTruthy();
		expect(getByText("always-on")).toBeTruthy();
		expect(getByText("No content.")).toBeTruthy();
	});

	it("renders the authoritative setting changes as label: old → new", () => {
		const b = bundle();
		b.lorebooks[0] = {
			...b.lorebooks[0]!,
			mode: "edit",
			settingChanges: { scanDepth: { oldValue: 10, newValue: 25 } },
		};
		b.entries[1] = {
			...b.entries[1]!,
			settingChanges: { stickyWindow: { oldValue: 0, newValue: 4 } },
		};
		const { getByText } = renderReview({ bundle: b, ...allSelected(b) });
		expect(getByText("Scan Depth:")).toBeTruthy();
		expect(getByText("Sticky Window:")).toBeTruthy();
		expect(getByText("10")).toBeTruthy();
		expect(getByText("25")).toBeTruthy();
		expect(getByText("4")).toBeTruthy();
	});

	it("wraps long setting values in full while preserving the old → new grid", () => {
		const b = bundle();
		const oldValue = "A long prior setting value that must remain readable on a narrow touch pane";
		const newValue = "A long replacement setting value that must remain readable on a narrow touch pane";
		b.lorebooks[0] = {
			...b.lorebooks[0]!,
			settingChanges: { characterStrategy: { oldValue, newValue } },
		};
		const { getByText } = renderReview({ bundle: b, ...allSelected(b) });
		const oldNode = getByText(oldValue);
		const newNode = getByText(newValue);
		expect(oldNode.textContent).toBe(oldValue);
		expect(newNode.textContent).toBe(newValue);
		expect(oldNode.className).toContain("break-words");
		expect(newNode.className).toContain("break-words");
		expect(oldNode.className).not.toContain("truncate");
		expect(newNode.className).not.toContain("truncate");
	});

	it("does not add a setting row to a new entry with only default fields", () => {
		const b: CoauthorLoreBundle = {
			lorebooks: [{ id: "lb1", name: "L", description: "", scopeType: "global", enabled: true }],
			entries: [{ id: "e1", lorebookId: "lb1", title: "Empty", content: "", keys: [], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true }],
		};
		const { queryByText } = renderReview({ bundle: b, ...allSelected(b) });
		expect(queryByText("Constant:")).toBeNull();
		expect(queryByText("Sticky Window:")).toBeNull();
	});

	it("hides the key-chip section for a keyless, contentless entry", () => {
		const b: CoauthorLoreBundle = {
			lorebooks: [{ id: "lb1", name: "L", description: "", scopeType: "global", enabled: true }],
			entries: [{ id: "e1", lorebookId: "lb1", title: "Empty", content: "", keys: [], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true }],
		};
		const { queryByText, getByText } = renderReview({
			bundle: b,
			selectedLorebookIds: new Set(["lb1"]),
			selectedEntryIds: new Set(["e1"]),
		});
		expect(getByText("No content.")).toBeTruthy();
		expect(queryByText("Alt")).toBeNull(); // no secondary-keys label
	});
});

describe("CoauthorLoreReview — per-item toggles (CTX-L3)", () => {
	it("clicking a lorebook checkbox fires onToggleLorebook with its id", () => {
		const { getAllByRole, onToggleLorebook } = renderReview();
		// Checkboxes in DOM order: lb1, e1, lb2, e2. lb1 is first.
		const checks = getAllByRole("checkbox");
		fireEvent.click(checks[0]!);
		expect(onToggleLorebook).toHaveBeenCalledWith("lb1");
		expect(onToggleLorebook).toHaveBeenCalledTimes(1);
	});

	it("clicking an entry checkbox fires onToggleEntry with its id", () => {
		const { getAllByRole, onToggleEntry } = renderReview();
		const checks = getAllByRole("checkbox");
		// checks[1] is e1 (entry under lb1).
		fireEvent.click(checks[1]!);
		expect(onToggleEntry).toHaveBeenCalledWith("e1");
	});

	it("applying disables every checkbox (no mid-apply toggles)", () => {
		const { getAllByRole } = renderReview({ applying: true });
		for (const c of getAllByRole("checkbox")) {
			expect((c as HTMLButtonElement).disabled).toBe(true);
		}
	});
});

describe("CoauthorLoreReview — parent-dependency (CTX-L3)", () => {
	it("an entry checkbox is DISABLED when its parent lorebook is deselected", () => {
		const b = bundle();
		const { getAllByRole } = renderReview({
			bundle: b,
			// lb1 deselected, lb2 selected; all entries still "selected" in state.
			selectedLorebookIds: new Set(["lb2"]),
			selectedEntryIds: new Set(b.entries.map((e) => e.id)),
		});
		const checks = getAllByRole("checkbox") as HTMLButtonElement[];
		// checks[0] = lb1 (deselected → still enabled, user can re-select it)
		expect(checks[0]!.disabled).toBe(false);
		// checks[1] = e1 (parent lb1 deselected → disabled)
		expect(checks[1]!.disabled).toBe(true);
		// checks[3] = e2 (parent lb2 selected → enabled)
		expect(checks[3]!.disabled).toBe(false);
	});

	it("clicking a disabled entry checkbox does NOT fire onToggleEntry", () => {
		const b = bundle();
		const { getAllByRole, onToggleEntry } = renderReview({
			bundle: b,
			selectedLorebookIds: new Set(["lb2"]), // lb1 deselected → e1 disabled
			selectedEntryIds: new Set(b.entries.map((e) => e.id)),
		});
		const checks = getAllByRole("checkbox") as HTMLButtonElement[];
		fireEvent.click(checks[1]!); // e1 — disabled
		expect(onToggleEntry).not.toHaveBeenCalled();
	});

	it("a deselected parent visually dims its entries (orphaned indication)", () => {
		const b = bundle();
		const { container } = renderReview({
			bundle: b,
			selectedLorebookIds: new Set(["lb2"]),
			selectedEntryIds: new Set(b.entries.map((e) => e.id)),
		});
		// The e1 entry card carries opacity-50 when its parent is deselected.
		expect(container.textContent).toContain("Eldoria");
		const entryCard = Array.from(container.querySelectorAll("div")).find((d) =>
			d.classList.contains("opacity-50")
			&& d.textContent?.includes("Eldoria")
			&& d.textContent?.includes("always-on") === false,
		);
		expect(entryCard).toBeDefined();
		// Contrast: the entry whose parent lb2 IS selected does not carry opacity-50.
		const selectedEntryDimmed = Array.from(container.querySelectorAll("div")).find((d) =>
			d.classList.contains("opacity-50") && d.textContent?.includes("Vex's Fear"),
		);
		expect(selectedEntryDimmed).toBeUndefined();
	});
});

describe("CoauthorLoreReview — edit badge (CE-B2)", () => {
	it("shows the editing badge on mode:'edit' lorebooks and entries, not on create nodes", () => {
		const b: CoauthorLoreBundle = {
			lorebooks: [
				{ id: "lbNew", name: "New Book", description: "", scopeType: "entity", enabled: true },
				{ id: "lbEdit", name: "Existing Book", description: "", scopeType: "entity", enabled: true, mode: "edit" },
			],
			entries: [
				{ id: "eNew", lorebookId: "lbNew", title: "Fresh", content: "c", keys: [], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
				{ id: "eEdit", lorebookId: "lbEdit", title: "Tweaked", content: "c", keys: [], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true, mode: "edit" },
			],
		};
		const { container, getAllByText } = renderReview({ bundle: b, ...allSelected(b) });
		// Both edit nodes (one lorebook + one entry) carry the editing badge.
		expect(getAllByText("editing")).toHaveLength(2);
		// The create nodes render their titles without an editing badge.
		expect(container.textContent).toContain("Fresh");
		expect(container.textContent).toContain("Tweaked");
	});

	it("renders a verified persisted-parent entry even when no lorebook node is proposed", () => {
		const b: CoauthorLoreBundle = {
			lorebooks: [],
			entries: [
				{ id: "ePersisted", lorebookId: "lb_existing", title: "Cross-turn edit", content: "Updated prose", keys: ["trigger"], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true, mode: "edit", parentMode: "persisted" },
			],
		};
		const { getByText, getByRole } = renderReview({ bundle: b, ...allSelected(b) });
		expect(getByText("Existing lorebook")).toBeTruthy();
		expect(getByText("lb_existing")).toBeTruthy();
		expect(getByText("Cross-turn edit")).toBeTruthy();
		// No proposed parent checkbox exists; the entry is independently selectable.
		expect((getByRole("checkbox") as HTMLButtonElement).disabled).toBe(false);
	});
});

it("shows a clipped persisted lorebook id in a measured tooltip", async () => {
  const scrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollWidth");
  const clientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", { configurable: true, get: () => 300 });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 100 });
  try {
    const b: CoauthorLoreBundle = { lorebooks: [], entries: [{ id: "ePersisted", lorebookId: "lb_existing", title: "Cross-turn edit", content: "Updated prose", keys: [], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true, mode: "edit", parentMode: "persisted" }] };
    const view = renderReview({ bundle: b, ...allSelected(b) });
    const value = view.getByText("lb_existing");
    expect(value.className).toContain("truncate max-w-[16rem]");
    fireEvent.pointerMove(value, { pointerType: "mouse" });
    expect((await view.findByRole("tooltip")).textContent).toBe("lb_existing");
    view.unmount();
  } finally {
    if (scrollWidth) Object.defineProperty(HTMLElement.prototype, "scrollWidth", scrollWidth);
    else delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
    if (clientWidth) Object.defineProperty(HTMLElement.prototype, "clientWidth", clientWidth);
    else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  }
});
