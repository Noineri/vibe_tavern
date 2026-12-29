/**
 * Step 1 characterization tests (SIDECHAT_ATTACHMENT_AND_TOOL_DISPLAY_REPORT):
 * drive the REAL AgentShell (`sidechat-ooc`) over a fetch-level router with
 * controllable SSE streams to pin CURRENT UI ownership across composer pills,
 * draft files, pending/confirmed user rows, opened viewers, outgoing request
 * bodies, session switches, paged history, reload, missing targets, duplicate
 * names, Stop before/after `user-message-saved`, and Retry.
 *
 * L1 notes:
 * - paths are repo-relative only;
 * - globalThis.fetch is restored in beforeEach, afterEach, and afterAll;
 * - waits use deferred stream controllers + waitFor (zero bare sleeps);
 * - Tooltip and use-mobile mocks take load-time copies (R15);
 * - isolated i18next instance avoids poisoning shared-worker siblings (R13).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { testFetch } from "@vibe-tavern/test-fetch";
import type { ReactNode } from "react";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { CHAT_MODE, type AgentThreadOwner, type Attachment, type PromptPresetDto } from "@vibe-tavern/domain";
import type {
	AgentFeedResponse,
	AgentKindSettingsWire,
	ExperienceCopilotContextLink,
	ExperienceCopilotMessageWire,
	ExperienceCopilotThreadWire,
} from "@vibe-tavern/api-contracts";
import { agentFeedPageFromMessages } from "../../../../test/agent-feed-page.js";
import {
	chatThread,
	flushSessionLoad,
	jsonResponse,
	resetShellStores,
	seedShellStores,
	shellRouter,
} from "../../../../test/agent-shell-harness.js";
import { useDomEnv } from "../../../../test/dom-env.js";
import { wireProviderProfile } from "../../../../test/wire-fixtures.js";
import type { ProviderProfileRecord } from "../../../api/types.js";
import { SIDECHAT_AGENT_KIND } from "../../../api/agent-kind-served-modes.js";
import { useSnapshotStore } from "../../../stores/snapshot-store.js";

useDomEnv();

let mobileOverride = false;

interface DeferredSse {
	started: Promise<void>;
	enqueue: (chunk: string) => void;
	close: () => void;
	error: (err: unknown) => void;
}

function createDeferredSse(signal?: AbortSignal | null): { handle: DeferredSse; response: Response } {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	let markStarted!: () => void;
	let closed = false;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	const encoder = new TextEncoder();
	const abort = () => {
		if (closed) return;
		closed = true;
		try {
			controller.error(signal?.reason ?? new DOMException("Aborted", "AbortError"));
		} catch {
			// Stream already terminated.
		}
	};
	const stream = new ReadableStream<Uint8Array>({
		start(c) {
			controller = c;
			if (signal?.aborted) abort();
			else signal?.addEventListener("abort", abort, { once: true });
			markStarted();
		},
		cancel() {
			closed = true;
			signal?.removeEventListener("abort", abort);
		},
	});
	return {
		handle: {
			started,
			enqueue: (chunk: string) => {
				if (!closed) {
					try {
						controller.enqueue(encoder.encode(chunk));
					} catch {
						closed = true;
					}
				}
			},
			close: () => {
				if (closed) return;
				closed = true;
				signal?.removeEventListener("abort", abort);
				try {
					controller.close();
				} catch {
					// Already closed/errored.
				}
			},
			error: (err: unknown) => {
				if (closed) return;
				closed = true;
				signal?.removeEventListener("abort", abort);
				controller.error(err);
			},
		},
		response: new Response(stream, {
			headers: { "Content-Type": "text/event-stream" },
		}),
	};
}

interface RouterState {
	activeThread: ExperienceCopilotThreadWire | null;
	sessions: ExperienceCopilotThreadWire[];
	newSession: ExperienceCopilotThreadWire;
	messagesByThread: Record<string, ExperienceCopilotMessageWire[]>;
	olderPageByThread: Record<string, AgentFeedResponse | undefined>;
	contextLinksByThread: Record<string, ExperienceCopilotContextLink[]>;
	streamBodies: Array<{ threadId: string; body: Record<string, unknown> }>;
	streamResponder: ((threadId: string, body: Record<string, unknown>, signal?: AbortSignal | null) => Promise<Response>) | null;
	feedRequests: Array<{ threadId: string; before: string | null }>;
	contextLinkPatches: Array<{ threadId: string; links: ExperienceCopilotContextLink[] }>;
	assetTexts: Record<string, string>;
}

const router: RouterState = {
	activeThread: null,
	sessions: [],
	newSession: chatThread({ id: "sidechat-thread-new" }),
	messagesByThread: {},
	olderPageByThread: {},
	contextLinksByThread: {},
	streamBodies: [],
	streamResponder: null,
	feedRequests: [],
	contextLinkPatches: [],
	assetTexts: {},
};

function threadMessages(threadId: string): ExperienceCopilotMessageWire[] {
	return router.messagesByThread[threadId] ?? [];
}

function threadLinks(threadId: string): ExperienceCopilotContextLink[] {
	return router.contextLinksByThread[threadId] ?? [];
}

let activeSse: ReturnType<typeof createDeferredSse> | null = null;
let lastRequestUrl: URL | null = null;

const baseShellRouter = shellRouter({
	agentChats: {
		get activeThread() {
			return router.activeThread;
		},
		get messages() {
			return router.activeThread ? threadMessages(router.activeThread.id) : [];
		},
		get sessions() {
			return router.sessions;
		},
		get newSession() {
			return router.newSession;
		},
	},
	custom: ({ path, method, init }) => {
		if (method === "GET" && path.endsWith("/api/agent-runs")) {
			return jsonResponse([]);
		}
		if (method === "POST" && /\/api\/experience-copilot\/[^/]+\/stop$/.test(path)) {
			if (activeSse) {
				activeSse.handle.enqueue('event: abort\ndata: {}\n\n');
				activeSse.handle.close();
				activeSse = null;
			}
			return jsonResponse({ stopped: true });
		}
		if (method === "GET" && path.endsWith("/api/copilot/skills")) {
			return jsonResponse({ entries: [], errors: [] });
		}
		if (method === "POST" && path.endsWith("/api/assets/upload")) {
			return jsonResponse({ assetId: "asset-note-1", url: "/api/assets/asset-note-1", tokenCount: 12 });
		}
		const assetMatch = /\/api\/assets\/([^/]+)$/.exec(path);
		if (method === "GET" && assetMatch) {
			const text = router.assetTexts[decodeURIComponent(assetMatch[1]!)];
			return text !== undefined ? new Response(text, { status: 200, headers: { "Content-Type": "text/markdown" } }) : new Response("not found", { status: 404 });
		}
		const feedMatch = /\/api\/agent\/threads\/([^/]+)\/feed$/.exec(path);
		if (method === "GET" && feedMatch) {
			const threadId = feedMatch[1]!;
			const before = lastRequestUrl?.searchParams.get("before") ?? null;
			router.feedRequests.push({ threadId, before });
			const older = router.olderPageByThread[threadId];
			if (before !== null && older !== undefined) {
				return jsonResponse(older);
			}
			const page = agentFeedPageFromMessages(
				threadId,
				threadMessages(threadId),
				older !== undefined ? { hasOlder: true, cursors: { before: "cursor-older", after: null } } : {},
				older !== undefined ? 10 : 0,
			);
			return jsonResponse(page);
		}
		const msgMatch = /\/api\/experience-copilot\/([^/]+)\/messages$/.exec(path);
		if (method === "GET" && msgMatch) {
			return jsonResponse(threadMessages(msgMatch[1]!));
		}
		const linksMatch = /\/api\/experience-copilot\/([^/]+)\/context-links$/.exec(path);
		if (method === "GET" && linksMatch) {
			return jsonResponse(threadLinks(linksMatch[1]!));
		}
		if (method === "PATCH" && linksMatch) {
			const body = JSON.parse(String(init?.body ?? "{}")) as { links?: ExperienceCopilotContextLink[] };
			router.contextLinksByThread[linksMatch[1]!] = body.links ?? [];
			router.contextLinkPatches.push({ threadId: linksMatch[1]!, links: body.links ?? [] });
			return jsonResponse(router.contextLinksByThread[linksMatch[1]!]);
		}
		const activateMatch = /\/api\/experience-copilot\/([^/]+)\/activate$/.exec(path);
		if (method === "POST" && activateMatch) {
			const target = router.sessions.find((s) => s.id === activateMatch[1]) ?? router.activeThread;
			if (target) router.activeThread = { ...target, contextLinks: threadLinks(target.id) };
			return jsonResponse(router.activeThread);
		}
		const streamMatch = /\/api\/experience-copilot\/([^/]+)\/stream$/.exec(path);
		if (method === "POST" && streamMatch) {
			const threadId = streamMatch[1]!;
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
			router.streamBodies.push({ threadId, body });
			if (router.streamResponder) return router.streamResponder(threadId, body, init?.signal);
			return Promise.resolve(
				new Response('event: finish\ndata: {"finishReason":"stop"}\n\n', {
					headers: { "Content-Type": "text/event-stream" },
				}),
			);
		}
		return null;
	},
});

const fetchRouter = mock((input: RequestInfo | URL, init?: RequestInit) => {
	lastRequestUrl = new URL(String(input), "http://gateway.test");
	return baseShellRouter(input, init);
});

// R15: load-time copy of real modules before registering mock.module.
const realTooltip = { ...(await import("../../shared/Tooltip.js")) };
mock.module("../../shared/Tooltip.js", () => ({
	...realTooltip,
	CustomTooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
	TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const realMobile = { ...(await import("../../../hooks/use-mobile.js")) };
mock.module("../../../hooks/use-mobile.js", () => ({
	...realMobile,
	useIsMobile: () => mobileOverride,
}));

let render: typeof import("@testing-library/react").render;
let act: typeof import("@testing-library/react").act;
let waitFor: typeof import("@testing-library/react").waitFor;
let fireEvent: typeof import("@testing-library/react").fireEvent;
let AgentShell: typeof import("../../shared/agent-shell/AgentShell.js").AgentShell;

const realFetch = globalThis.fetch;

beforeAll(async () => {
	({ render, act, waitFor, fireEvent } = await import("@testing-library/react"));
	({ AgentShell } = await import("../../shared/agent-shell/AgentShell.js"));
	await import("./sidechat-host.js");
});

afterAll(() => {
	globalThis.fetch = realFetch;
});

const PROFILES: ProviderProfileRecord[] = [
	wireProviderProfile({
		id: "p1",
		name: "Active RP provider",
		isActive: true,
		defaultModel: "m1",
		cachedModels: {
			models: [{ id: "m1", label: "Model One", contextLength: 128000, capabilities: { tools: true } }],
			cachedAt: "2026-01-01T00:00:00.000Z",
		},
	}),
];

const KIND_MAP: Record<string, AgentKindSettingsWire> = {
	[SIDECHAT_AGENT_KIND]: {
		agentKind: SIDECHAT_AGENT_KIND,
		providerProfileId: "p1",
		modelName: "m1",
		defaultProfileId: null,
		updatedAt: "",
		servesChatModes: [CHAT_MODE.rp],
		autoCompactDefault: true,
	},
};

function presetFixture(id: string, name: string): PromptPresetDto {
	return {
		id,
		name,
		system: "",
		jailbreak: "",
		prefill: "",
		authorsNote: "",
		authorsNoteDepth: 0,
		authorsNotePosition: "in_prompt",
		authorsNoteRole: "system",
		summary: "",
		tools: "",
		nsfw: "",
		enhanceDefinitions: "",
		customInjections: [],
		promptOrder: [],
		advancedMode: false,
		mergeConsecutiveRoles: false,
		perSendPrefillEnabled: false,
		scriptAiSystemPrompt: "",
		aiAssistantPrompts: "",
		createdAt: "",
		updatedAt: "",
	};
}

function characterSummary(id: string, name: string) {
	return {
		id,
		name,
		subtitle: "",
		tags: [],
		avatarAssetId: null,
		avatarFullAssetId: null,
		avatarCropJson: null,
		avatarExt: null,
		avatarFullExt: null,
		updatedAt: "",
	};
}

function fileFixture(overrides: Partial<Attachment> = {}): Attachment {
	return {
		id: "att-1",
		assetId: "asset-note-1",
		type: "file",
		name: "notes.md",
		mimeType: "text/markdown",
		sizeBytes: 12,
		tokenCount: 12,
		...overrides,
	};
}

const CHAT_OWNER: AgentThreadOwner = { kind: "chat", chatId: "chat-1", branchId: "branch-1", agentKind: SIDECHAT_AGENT_KIND };

function withIsolatedI18n(node: ReactNode) {
	const instance = createInstance();
	void instance.init({
		lng: "en",
		fallbackLng: "en",
		resources: {},
		ns: ["translation"],
		defaultNS: "translation",
		keySeparator: false,
		nsSeparator: false,
		interpolation: { prefix: "{", suffix: "}", escapeValue: false },
	});
	return <I18nextProvider i18n={instance}>{node}</I18nextProvider>;
}

function mentionOptions(): HTMLElement[] {
	const listbox = document.body.querySelector('[role="listbox"][aria-label="copilot_mention_picker_label"]');
	return Array.from(listbox?.querySelectorAll('[role="option"]') ?? []);
}

function openMention(getByTestId: (id: string) => HTMLElement, value: string): HTMLTextAreaElement {
	const ta = getByTestId("copilot-chat-input") as HTMLTextAreaElement;
	fireEvent.change(ta, { target: { value } });
	ta.setSelectionRange(value.length, value.length);
	fireEvent.select(ta);
	return ta;
}

async function attachFile(name = "notes.md", content = "FILE-TEXT") {
	const input = document.body.querySelector('input[type="file"]') as HTMLInputElement;
	const file = new File([content], name, { type: "text/markdown" });
	fireEvent.change(input, { target: { files: [file] } });
}

beforeEach(() => {
	mobileOverride = false;
	globalThis.fetch = testFetch(fetchRouter);
	resetShellStores();
	localStorage.clear();
	seedShellStores({ agentKinds: KIND_MAP, profiles: PROFILES, promptPresets: [presetFixture("pp1", "Deep RP")] });
	useSnapshotStore.setState({ allCharacters: [characterSummary("ch1", "Alice")] });
	router.activeThread = chatThread({ id: "thread-a" });
	router.sessions = [chatThread({ id: "thread-a", title: "Session A" }), chatThread({ id: "thread-b", title: "Session B" })];
	router.newSession = chatThread({ id: "thread-new" });
	router.messagesByThread = { "thread-a": [], "thread-b": [] };
	router.olderPageByThread = {};
	router.contextLinksByThread = { "thread-a": [], "thread-b": [] };
	router.streamBodies = [];
	router.streamResponder = null;
	router.feedRequests = [];
	router.contextLinkPatches = [];
	router.assetTexts = {};
	fetchRouter.mockClear();
});

afterEach(() => {
	activeSse?.handle.close();
	activeSse = null;
	globalThis.fetch = realFetch;
});

describe("sidechat UI message ownership baseline (Step 1)", () => {
	it("pins composer, pending row, confirmed row, viewer, and request body across pre-save and post-save stream pauses", async () => {
		let sse!: ReturnType<typeof createDeferredSse>;
		router.streamResponder = async (_tid, _body, signal) => {
			sse = createDeferredSse(signal);
			return sse.response;
		};

		const view = render(withIsolatedI18n(<AgentShell kind={SIDECHAT_AGENT_KIND} owner={CHAT_OWNER} isMobile={false} />));
		await flushSessionLoad();

		// Select preset, @character, and upload normal file together.
		const ta = openMention(view.getByTestId, "@Deep");
		await waitFor(() => expect(mentionOptions()).toHaveLength(1));
		fireEvent.keyDown(ta, { key: "Enter" });
		await waitFor(() => expect(view.getByTestId("copilot-context-pill-prompt_preset-pp1")).toBeTruthy());

		openMention(view.getByTestId, "@Alice");
		await waitFor(() => expect(mentionOptions()).toHaveLength(1));
		fireEvent.keyDown(ta, { key: "Enter" });
		await waitFor(() => expect(view.getByTestId("agent-attached-row").textContent).toContain("Alice.md"));
		expect(view.queryByTestId("copilot-context-pill-character-ch1")).toBeNull();
		expect(router.contextLinksByThread["thread-a"]).toEqual([{ targetType: "prompt_preset", targetId: "pp1" }]);

		await attachFile("notes.md", "LOCAL-NOTE");
		await waitFor(() => expect(view.getByTestId("agent-attached-row").textContent).toContain("notes.md"));

		fireEvent.change(ta, { target: { value: "Inspect all three." } });
		fireEvent.click(view.getByTestId("copilot-send-btn"));
		await waitFor(() => expect(router.streamBodies).toHaveLength(1));
		await sse.handle.started;

		// Outgoing body carries promptAttachments + normal file attachments + characterAttachments.
		const body = router.streamBodies[0]!.body;
		expect(body.promptAttachments).toEqual([{ presetId: "pp1" }]);
		expect((body.attachments as Attachment[]).map((a) => a.name)).toEqual(["notes.md"]);
		expect(body.characterAttachments).toEqual([{ characterId: "ch1" }]);

		// BEFORE user-message-saved: plain sidechat send clears draft file chip,
		// moves preset and character snapshot chips onto the pending user row.
		expect(view.queryByTestId("copilot-context-pill-prompt_preset-pp1")).toBeNull();
		expect(view.queryByTestId("copilot-context-pill-character-ch1")).toBeNull();
		expect(view.getByTestId("agent-attached-row").textContent).not.toContain("notes.md");
		expect(view.getByTestId("agent-attached-row").textContent).not.toContain("Alice.md");

		// Pending row shows text + file chip + pending character snapshot + pending preset chip.
		const pendingList = view.getByTestId("copilot-message-list");
		expect(pendingList.textContent).toContain("Inspect all three.");
		expect(pendingList.textContent).toContain("notes.md");
		expect(pendingList.textContent).toContain("Alice.md");
		expect(pendingList.textContent).toContain("Deep RP");
		expect(pendingList.textContent).toContain("prompt_attachment_sending");
		expect(view.queryByRole("button", { name: /prompt_attachment_view/ })).toBeNull();

		// Emit user-message-saved: server saved row with notes.md + Alice.md; preset link stays unconsumed until finish.
		router.assetTexts["asset-char-1"] = "# PERSONALITY\nALICE-SNAPSHOT-TEXT";
		router.messagesByThread["thread-a"] = [
			{
				id: "u1",
				threadId: "thread-a",
				role: "user",
				content: "Inspect all three.",
				toolCallsJson: null,
				toolCallId: null,
				reasoning: null,
				reasoningDurationMs: null,
				createdAt: "2026-01-01T00:00:00Z",
				attachments: [
					fileFixture(),
					fileFixture({ id: "att-char-1", assetId: "asset-char-1", name: "Alice.md", sizeBytes: 34, tokenCount: 9 }),
				],
				promptAttachments: [{ presetId: "pp1", displayName: "Deep RP", promptText: "<rp_prompt>RAW-SNAPSHOT</rp_prompt>" }],
			},
		];
		await act(async () => {
			sse.handle.enqueue('event: user-message-saved\ndata: {"messageId":"u1"}\n\n');
		});

		// AFTER user-message-saved (before finish): submitted character stays consumed,
		// draft file stays cleared, preset stays on the pending row.
		expect(view.getByTestId("agent-attached-row").textContent).not.toContain("notes.md");
		expect(view.getByTestId("agent-attached-row").textContent).not.toContain("Alice.md");
		expect(view.queryByTestId("copilot-context-pill-prompt_preset-pp1")).toBeNull();

		// Finish turn: server consumes preset link; no permanent character link exists.
		router.contextLinksByThread["thread-a"] = [];
		await act(async () => {
			sse.handle.enqueue('event: finish\ndata: {"finishReason":"stop"}\n\n');
			sse.handle.close();
		});

		await waitFor(() => expect(view.queryByTestId("copilot-context-pill-prompt_preset-pp1")).toBeNull());
		expect(router.contextLinksByThread["thread-a"]).toEqual([]);
		await waitFor(() => expect(view.getByTestId("copilot-message-list").textContent).toContain("Deep RP"));
		const confirmedList = view.getByTestId("copilot-message-list");
		expect(confirmedList.textContent).toContain("notes.md");
		expect(confirmedList.textContent).toContain("Alice.md");

		// Prompt viewer shows raw fallback for malformed snapshot; sent character file opens full content.
		fireEvent.click(view.getByRole("button", { name: /prompt_attachment_view/ }));
		await waitFor(() => expect(view.getByTestId("prompt-attachment-raw-scroll").textContent).toBe("<rp_prompt>RAW-SNAPSHOT</rp_prompt>"));
		expect(view.getByText("prompt_attachment_fallback_notice")).toBeTruthy();
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
		await waitFor(() => expect(view.queryByTestId("prompt-attachment-raw-scroll")).toBeNull());

		const userEvent = (await import("@testing-library/user-event")).default;
		const fileMenus = view.getAllByRole("button", { name: "attachment_file_actions" });
		await userEvent.setup().click(fileMenus[1]!);
		await userEvent.setup().click(await view.findByRole("menuitem", { name: "attachment_view_file" }));
		await waitFor(() => expect(view.getByTestId("sent-file-summary-scroll").textContent).toBe("# PERSONALITY\nALICE-SNAPSHOT-TEXT"));
	});

	it("pins missing targets, duplicate names, session switch, paged history, and reload", async () => {
		// Dangling catalog entries render raw IDs; duplicate names remain distinct by ID.
		seedShellStores({
			agentKinds: KIND_MAP,
			profiles: PROFILES,
			promptPresets: [presetFixture("pp-a", "Twin"), presetFixture("pp-b", "Twin")],
		});
		useSnapshotStore.setState({ allCharacters: [characterSummary("ch-a", "Alex"), characterSummary("ch-b", "Alex")] });
		router.contextLinksByThread["thread-a"] = [
			{ targetType: "prompt_preset", targetId: "pp-deleted" },
			{ targetType: "character", targetId: "ch-deleted" },
		];
		router.activeThread = { ...chatThread({ id: "thread-a" }), contextLinks: router.contextLinksByThread["thread-a"] };
		router.olderPageByThread["thread-a"] = agentFeedPageFromMessages(
			"thread-a",
			[
				{
					id: "older-u1",
					threadId: "thread-a",
					role: "user",
					content: "Older turn",
					toolCallsJson: null,
					toolCallId: null,
					reasoning: null,
					reasoningDurationMs: null,
					createdAt: "2025-12-31T00:00:00Z",
					attachments: [fileFixture({ id: "old-att", name: "archive.md" })],
					promptAttachments: [{ presetId: "pp-old", displayName: "Old Preset", promptText: "<rp_prompt>OLDER-VIEW</rp_prompt>" }],
				},
			],
			{ hasOlder: false, hasNewer: true, cursors: { before: null, after: "cursor-newer" } },
			0,
		);
		router.messagesByThread["thread-a"] = [
			{
				id: "recent-u2",
				threadId: "thread-a",
				role: "user",
				content: "Recent turn",
				toolCallsJson: null,
				toolCallId: null,
				reasoning: null,
				reasoningDurationMs: null,
				createdAt: "2026-01-01T00:00:00Z",
			},
		];

		const first = render(withIsolatedI18n(<AgentShell kind={SIDECHAT_AGENT_KIND} owner={CHAT_OWNER} isMobile={false} />));
		await flushSessionLoad();

		// Dangling IDs appear verbatim as pill labels.
		await waitFor(() => expect(first.getByTestId("copilot-context-pill-prompt_preset-pp-deleted").textContent).toContain("pp-deleted"));
		expect(first.getByTestId("copilot-context-pill-character-ch-deleted").textContent).toContain("ch-deleted");

		// Load older page and verify its attachment and snapshot viewer.
		const loadOlder = first.getByRole("button", { name: "agent_feed_load_older" });
		fireEvent.click(loadOlder);
		await waitFor(() => expect(first.getByTestId("copilot-message-list").textContent).toContain("Older turn"));
		expect(first.getByTestId("copilot-message-list").textContent).toContain("archive.md");
		expect(first.getByTestId("copilot-message-list").textContent).toContain("Old Preset");
		fireEvent.click(first.getByRole("button", { name: /prompt_attachment_view/ }));
		await waitFor(() => expect(first.getByTestId("prompt-attachment-raw-scroll").textContent).toBe("<rp_prompt>OLDER-VIEW</rp_prompt>"));
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
		await waitFor(() => expect(first.queryByTestId("prompt-attachment-raw-scroll")).toBeNull());

		// Duplicate names stay listed in @ picker even after the first ID is pinned.
		const ta = openMention(first.getByTestId, "@Twin");
		await waitFor(() => expect(mentionOptions()).toHaveLength(2));
		fireEvent.keyDown(ta, { key: "Enter" });
		await waitFor(() => expect(first.getByTestId("copilot-context-pill-prompt_preset-pp-a")).toBeTruthy());
		openMention(first.getByTestId, "@Twin");
		await waitFor(() => expect(mentionOptions()).toHaveLength(2));
		fireEvent.keyDown(ta, { key: "ArrowDown" });
		fireEvent.keyDown(ta, { key: "Enter" });
		await waitFor(() => expect(first.getByTestId("copilot-context-pill-prompt_preset-pp-b")).toBeTruthy());

		// Switch session -> Session B has no leaked pills or messages.
		fireEvent.click(first.getByTestId("copilot-session-switcher-trigger"));
		await waitFor(() => expect(first.getByText("Session B")).toBeTruthy());
		fireEvent.click(first.getByText("Session B"));
		await flushSessionLoad();
		await waitFor(() => expect(first.queryByTestId("copilot-message-list")).toBeNull());
		expect(first.getByText("sidechat_empty_hint")).toBeTruthy();
		expect(first.queryByTestId("copilot-context-pill-prompt_preset-pp-a")).toBeNull();
		first.unmount();

		// Reload Session A directly.
		router.activeThread = { ...chatThread({ id: "thread-a" }), contextLinks: [{ targetType: "character", targetId: "ch-deleted" }] };
		const reloaded = render(withIsolatedI18n(<AgentShell kind={SIDECHAT_AGENT_KIND} owner={CHAT_OWNER} isMobile={false} />));
		await flushSessionLoad();
		await waitFor(() => expect(reloaded.getByTestId("copilot-message-list").textContent).toContain("Recent turn"));
		expect(reloaded.queryByTestId("copilot-context-pill-prompt_preset-pp-a")).toBeNull();
		expect(reloaded.getByTestId("copilot-context-pill-character-ch-deleted")).toBeTruthy();
	});

	it("pins Stop before and after user-message-saved and Retry after post-save SSE error", async () => {
		// 1. Stop BEFORE user-message-saved keeps preset and character pills;
		// plain send (no quote drafts) already cleared the draft file on Send.
		let preStop!: ReturnType<typeof createDeferredSse>;
		router.streamResponder = async (_tid, _body, signal) => {
			preStop = createDeferredSse(signal);
			activeSse = preStop;
			return preStop.response;
		};
		router.contextLinksByThread["thread-a"] = [
			{ targetType: "prompt_preset", targetId: "pp1" },
			{ targetType: "character", targetId: "ch1" },
		];
		router.activeThread = { ...chatThread({ id: "thread-a" }), contextLinks: router.contextLinksByThread["thread-a"] };

		const view = render(withIsolatedI18n(<AgentShell kind={SIDECHAT_AGENT_KIND} owner={CHAT_OWNER} isMobile={false} />));
		await flushSessionLoad();
		await attachFile("stop-before.md", "DATA");
		await waitFor(() => expect(view.getByTestId("agent-attached-row").textContent).toContain("stop-before.md"));
		fireEvent.change(view.getByTestId("copilot-chat-input"), { target: { value: "Stop me early" } });
		fireEvent.click(view.getByTestId("copilot-send-btn"));
		await waitFor(() => expect(preStop).toBeDefined());
		await preStop.handle.started;
		fireEvent.click(view.getByTestId("copilot-cancel-btn"));
		await waitFor(() => expect(view.getByTestId("copilot-send-btn")).toBeTruthy());
		expect(view.getByTestId("copilot-context-pill-prompt_preset-pp1")).toBeTruthy();
		expect(view.getByTestId("copilot-context-pill-character-ch1")).toBeTruthy();
		// Baseline: plain send already cleared the draft file before Stop.
		expect(view.getByTestId("agent-attached-row").textContent).not.toContain("stop-before.md");

		// 2. Stop AFTER user-message-saved keeps the saved row and pending preset pill.
		let postStop!: ReturnType<typeof createDeferredSse>;
		router.streamResponder = async (_tid, _body, signal) => {
			postStop = createDeferredSse(signal);
			activeSse = postStop;
			return postStop.response;
		};
		fireEvent.change(view.getByTestId("copilot-chat-input"), { target: { value: "Stop me after save" } });
		fireEvent.click(view.getByTestId("copilot-send-btn"));
		await waitFor(() => expect(postStop).toBeDefined());
		await postStop.handle.started;
		router.messagesByThread["thread-a"] = [
			{
				id: "saved-stop-u1",
				threadId: "thread-a",
				role: "user",
				content: "Stop me after save",
				toolCallsJson: null,
				toolCallId: null,
				reasoning: null,
				reasoningDurationMs: null,
				createdAt: "2026-01-01T00:00:00Z",
				promptAttachments: [{ presetId: "pp1", displayName: "Deep RP", promptText: "<rp_prompt>STOP-SAVED</rp_prompt>" }],
			},
		];
		await act(async () => {
			postStop.handle.enqueue('event: user-message-saved\ndata: {"messageId":"saved-stop-u1"}\n\n');
		});
		fireEvent.click(view.getByTestId("copilot-cancel-btn"));
		await waitFor(() => expect(view.getByTestId("copilot-send-btn")).toBeTruthy());
		await waitFor(() => expect(view.getByTestId("copilot-message-list").textContent).toContain("Deep RP"));
		expect(view.getByTestId("copilot-context-pill-prompt_preset-pp1")).toBeTruthy();

		// 3. Post-save SSE error keeps saved row + pending preset pill; Retry sends regenerate without duplicating row.
		router.streamResponder = async (_tid, body) => {
			if (body.regenerate === true) {
				return new Response('event: finish\ndata: {"finishReason":"stop"}\n\n', {
					headers: { "Content-Type": "text/event-stream" },
				});
			}
			router.messagesByThread["thread-a"] = [
				{
					id: "saved-err-u1",
					threadId: "thread-a",
					role: "user",
					content: "Retry me",
					toolCallsJson: null,
					toolCallId: null,
					reasoning: null,
					reasoningDurationMs: null,
					createdAt: "2026-01-01T00:00:00Z",
					attachments: [fileFixture({ name: "stop-before.md" })],
					promptAttachments: [{ presetId: "pp1", displayName: "Deep RP", promptText: "<rp_prompt>SAVED</rp_prompt>" }],
				},
			];
			return new Response(
				'event: user-message-saved\ndata: {"messageId":"saved-err-u1"}\n\nevent: error\ndata: {"message":"boom","category":"server_error"}\n\n',
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		};

		fireEvent.change(view.getByTestId("copilot-chat-input"), { target: { value: "Retry me" } });
		fireEvent.click(view.getByTestId("copilot-send-btn"));
		await waitFor(() => expect(view.getByTestId("copilot-error-card-retry")).toBeTruthy());
		expect(view.getByTestId("agent-attached-row").textContent).not.toContain("stop-before.md");
		expect(view.getByTestId("copilot-context-pill-prompt_preset-pp1")).toBeTruthy();
		expect(view.getByTestId("copilot-message-list").textContent).toContain("Deep RP");

		fireEvent.click(view.getByTestId("copilot-error-card-retry"));
		await waitFor(() => expect(router.streamBodies).toHaveLength(4));
		expect(router.streamBodies[3]!.body.regenerate).toBe(true);
		expect(router.messagesByThread["thread-a"]).toHaveLength(1);
		expect(view.getByTestId("copilot-context-pill-prompt_preset-pp1")).toBeTruthy();
	});

	it("reconciles missing preset material cleanly once and keeps preset pill on cancelled finish", async () => {
		let cancelledSse!: ReturnType<typeof createDeferredSse>;
		router.streamResponder = async (_tid, _body, signal) => {
			cancelledSse = createDeferredSse(signal);
			return cancelledSse.response;
		};
		router.contextLinksByThread["thread-a"] = [{ targetType: "prompt_preset", targetId: "pp-missing" }];
		router.activeThread = { ...chatThread({ id: "thread-a" }), contextLinks: router.contextLinksByThread["thread-a"] };

		const view = render(withIsolatedI18n(<AgentShell kind={SIDECHAT_AGENT_KIND} owner={CHAT_OWNER} isMobile={false} />));
		await flushSessionLoad();
		await waitFor(() => expect(view.getByTestId("copilot-context-pill-prompt_preset-pp-missing")).toBeTruthy());

		// Cancelled finish keeps the unconsumed preset pill for retry.
		fireEvent.change(view.getByTestId("copilot-chat-input"), { target: { value: "Cancel finish" } });
		fireEvent.click(view.getByTestId("copilot-send-btn"));
		await waitFor(() => expect(cancelledSse).toBeDefined());
		await cancelledSse.handle.started;
		expect(view.queryByTestId("copilot-context-pill-prompt_preset-pp-missing")).toBeNull();
		expect(view.getByTestId("copilot-message-list").textContent).toContain("pp-missing");
		await act(async () => {
			cancelledSse.handle.enqueue('event: finish\ndata: {"finishReason":"cancelled"}\n\n');
			cancelledSse.handle.close();
		});
		await waitFor(() => expect(view.getByTestId("copilot-context-pill-prompt_preset-pp-missing")).toBeTruthy());

		// Successful send of a deleted preset clears the pending chip and leaves no broken viewer chip.
		router.streamResponder = async () => {
			router.contextLinksByThread["thread-a"] = [];
			router.messagesByThread["thread-a"] = [
				{
					id: "u-missing",
					threadId: "thread-a",
					role: "user",
					content: "Send missing preset",
					toolCallsJson: null,
					toolCallId: null,
					reasoning: null,
					reasoningDurationMs: null,
					createdAt: "2026-01-01T00:00:00Z",
				},
			];
			return new Response('event: finish\ndata: {"finishReason":"stop"}\n\n', {
				headers: { "Content-Type": "text/event-stream" },
			});
		};
		fireEvent.change(view.getByTestId("copilot-chat-input"), { target: { value: "Send missing preset" } });
		fireEvent.click(view.getByTestId("copilot-send-btn"));
		await waitFor(() => expect(view.getByTestId("copilot-message-list").textContent).toContain("Send missing preset"));
		await waitFor(() => expect(view.queryByTestId("copilot-context-pill-prompt_preset-pp-missing")).toBeNull());
		expect(view.queryByRole("button", { name: /prompt_attachment_view/ })).toBeNull();
		expect(view.getByTestId("copilot-message-list").textContent).not.toContain("pp-missing");
	});

	it("preserves unsent and pre-save-failed @character picks, consumes saved ones before Stop/Retry, and supports character-only sends", async () => {
		useSnapshotStore.setState({
			allCharacters: [
				characterSummary("ch1", "Alice"),
				characterSummary("ch2", "Bob"),
			],
		});
		let sse!: ReturnType<typeof createDeferredSse>;
		router.streamResponder = async (_tid, _body, signal) => {
			sse = createDeferredSse(signal);
			activeSse = sse;
			return sse.response;
		};

		const view = render(withIsolatedI18n(<AgentShell kind={SIDECHAT_AGENT_KIND} owner={CHAT_OWNER} isMobile={false} />));
		await flushSessionLoad();

		// 1. Character-only send (no text) enables Send and never PATCHes contextLinks.
		const ta = openMention(view.getByTestId, "@Alice");
		await waitFor(() => expect(mentionOptions()).toHaveLength(1));
		fireEvent.keyDown(ta, { key: "Enter" });
		await waitFor(() => expect(view.getByTestId("agent-attached-row").textContent).toContain("Alice.md"));
		expect(router.contextLinkPatches).toEqual([]);
		expect((view.getByTestId("copilot-send-btn") as HTMLButtonElement).disabled).toBe(false);

		// Pre-save Stop preserves Alice.md in the composer for retry.
		fireEvent.click(view.getByTestId("copilot-send-btn"));
		await waitFor(() => expect(router.streamBodies).toHaveLength(1));
		expect(router.streamBodies[0]!.body.content).toBeUndefined();
		expect(router.streamBodies[0]!.body.characterAttachments).toEqual([{ characterId: "ch1" }]);
		await sse.handle.started;
		fireEvent.click(view.getByTestId("copilot-cancel-btn"));
		await waitFor(() => expect(view.getByTestId("copilot-send-btn")).toBeTruthy());
		await waitFor(() => expect(view.getByTestId("agent-attached-row").textContent).toContain("Alice.md"));

		// 2. Resend Alice.md, pick Bob.md while Alice is streaming, emit user-message-saved + error:
		// Alice is consumed (no duplicate in composer on Retry), Bob stays untouched in composer.
		fireEvent.click(view.getByTestId("copilot-send-btn"));
		await waitFor(() => expect(router.streamBodies).toHaveLength(2));
		await sse.handle.started;
		openMention(view.getByTestId, "@Bob");
		await waitFor(() => expect(mentionOptions()).toHaveLength(1));
		fireEvent.keyDown(ta, { key: "Enter" });
		await waitFor(() => expect(view.getByTestId("agent-attached-row").textContent).toContain("Bob.md"));

		router.messagesByThread["thread-a"] = [
			{
				id: "u-char-saved",
				threadId: "thread-a",
				role: "user",
				content: "",
				toolCallsJson: null,
				toolCallId: null,
				reasoning: null,
				reasoningDurationMs: null,
				createdAt: "2026-01-01T00:00:00Z",
				attachments: [fileFixture({ id: "att-alice", assetId: "asset-alice", name: "Alice.md" })],
			},
		];
		await act(async () => {
			sse.handle.enqueue('event: user-message-saved\ndata: {"messageId":"u-char-saved"}\n\n');
			sse.handle.enqueue('event: error\ndata: {"message":"boom","category":"server_error"}\n\n');
			sse.handle.close();
		});

		await waitFor(() => expect(view.getByTestId("copilot-error-card-retry")).toBeTruthy());
		expect(view.getByTestId("agent-attached-row").textContent).not.toContain("Alice.md");
		expect(view.getByTestId("agent-attached-row").textContent).toContain("Bob.md");
		expect(view.getByTestId("copilot-message-list").textContent).toContain("Alice.md");
		expect(router.contextLinkPatches).toEqual([]);

		// Retry uses regenerate without duplicating the saved user row or Alice.md.
		router.streamResponder = async () =>
			new Response('event: finish\ndata: {"finishReason":"stop"}\n\n', {
				headers: { "Content-Type": "text/event-stream" },
			});
		fireEvent.click(view.getByTestId("copilot-error-card-retry"));
		await waitFor(() => expect(router.streamBodies).toHaveLength(3));
		expect(router.streamBodies[2]!.body.regenerate).toBe(true);
		expect(router.streamBodies[2]!.body.characterAttachments).toBeUndefined();
		expect(router.messagesByThread["thread-a"]).toHaveLength(1);
		expect(view.getByTestId("agent-attached-row").textContent).toContain("Bob.md");
	});
});
