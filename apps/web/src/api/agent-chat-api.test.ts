/**
 * SC-0c — owner-typed transport routing: a chat owner calls the SC-0b chat
 * routes, a script owner the script routes.
 *
 * The chat half pins the NEW `api/agent-chat-api.ts` client against the SC-0b
 * paths (`/api/agent/chats/:chatId/branches/:branchId/:kind/…`) — URL, method
 * and POST body. The script half pins the owner seam from the other side:
 * the registered `experience` host's transport maps
 * `{ kind: "script", scriptId }` back to the script lifecycle routes
 * (`/api/experience-copilot/script/:scriptId/…`), so the SC-0c re-typing did
 * not reroute a single script-owner call. Harness: the
 * chat-api-send-error.test.ts mockFetch pattern (fetch restored after each).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest, mock } from "bun:test";
import type { AgentThreadOwner } from "@vibe-tavern/domain";

const { useDomEnv } = await import("../../test/dom-env.js");
useDomEnv();

let chatApi: typeof import("./agent-chat-api.js");
let experienceApi: typeof import("./experience-copilot-api.js");
let scriptApi: typeof import("./script-agent-api.js");
let getAgentHost: typeof import("../lib/agent-host-registry.js").getAgentHost;
let RpcError: typeof import("./unwrap.js").RpcError;
type AgentHostTransport = import("../lib/agent-host-registry.js").AgentHostTransport;

beforeAll(async () => {
	chatApi = await import("./agent-chat-api.js");
	experienceApi = await import("./experience-copilot-api.js");
	scriptApi = await import("./script-agent-api.js");
	({ getAgentHost } = await import("../lib/agent-host-registry.js"));
	({ RpcError } = await import("./unwrap.js"));
	// Self-registers all three built-in hosts (module init side effect).
	await import("../components/build/editors/copilot/experience-agent-host.js");
	await import("../components/build/editors/script-agent-host.js");
	await import("../components/chat/sidechat/sidechat-host.js");
});

const originalFetch = globalThis.fetch;

type FetchImplementation = (
	input: Parameters<typeof fetch>[0],
	init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

let capturedUrl = "";
let capturedInit: RequestInit | undefined;

function respondWith(status: number, body: unknown): void {
	capturedUrl = "";
	capturedInit = undefined;
	globalThis.fetch = Object.assign(
		mock<FetchImplementation>(async (input, init) => {
			capturedUrl = input.toString();
			capturedInit = init;
			return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
		}),
		{ preconnect: originalFetch.preconnect },
	);
}

beforeEach(() => {
	globalThis.fetch = originalFetch;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
	jest.restoreAllMocks();
});

afterAll(() => {
	globalThis.fetch = originalFetch;
});

const chatOwner: AgentThreadOwner = {
	kind: "chat",
	chatId: "chat-1",
	branchId: "branch-1",
	agentKind: "sidechat-ooc",
};

const scriptOwner: AgentThreadOwner = { kind: "script", scriptId: "script-1" };

function chatBase(): string {
	if (chatOwner.kind !== "chat") throw new Error("fixture must be a chat owner");
	return `/api/agent/chats/${chatOwner.chatId}/branches/${chatOwner.branchId}/${chatOwner.agentKind}`;
}

function threadWire(id: string): Record<string, unknown> {
	return {
		id,
		scriptId: null,
		draftSessionId: null,
		title: `Session ${id}`,
		archivedAt: null,
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
		metrics: null,
		contextLinks: [],
		todo: [],
	};
}

/** The script-owner transport under test — the registered host's own. */
function experienceTransport(): AgentHostTransport {
	return getAgentHost("experience").transport;
}

describe("agent-chat-api — a chat owner calls the chat routes", () => {
	it("getActiveThread-equivalent (getAgentChatActive) GETs the chat active route and returns the thread", async () => {
		if (chatOwner.kind !== "chat") throw new Error("fixture must be a chat owner");
		respondWith(200, threadWire("thread-chat-1"));
		const thread = await chatApi.getAgentChatActive(chatOwner.chatId, chatOwner.branchId, chatOwner.agentKind);
		expect(capturedUrl).toContain(`${chatBase()}/active`);
		expect(capturedInit?.method ?? "GET").toBe("GET");
		expect((thread as { id: string }).id).toBe("thread-chat-1");
	});

	it("getAgentChatActive returns null before the first session", async () => {
		if (chatOwner.kind !== "chat") throw new Error("fixture must be a chat owner");
		respondWith(200, null);
		const thread = await chatApi.getAgentChatActive(chatOwner.chatId, chatOwner.branchId, chatOwner.agentKind);
		expect(capturedUrl).toContain(`${chatBase()}/active`);
		expect(thread).toBeNull();
	});

	it("listAgentChatSessions GETs the chat sessions route and returns the list", async () => {
		if (chatOwner.kind !== "chat") throw new Error("fixture must be a chat owner");
		respondWith(200, [threadWire("thread-chat-1"), threadWire("thread-chat-2")]);
		const sessions = await chatApi.listAgentChatSessions(chatOwner.chatId, chatOwner.branchId, chatOwner.agentKind);
		expect(capturedUrl).toContain(`${chatBase()}/sessions`);
		expect(sessions).toHaveLength(2);
	});

	it("startAgentChatSession POSTs the chat session route with the title", async () => {
		if (chatOwner.kind !== "chat") throw new Error("fixture must be a chat owner");
		respondWith(200, threadWire("thread-chat-3"));
		const thread = await chatApi.startAgentChatSession(chatOwner.chatId, chatOwner.branchId, chatOwner.agentKind, "Side thread");
		expect(capturedUrl).toContain(`${chatBase()}/session`);
		expect(capturedInit?.method).toBe("POST");
		expect(JSON.parse(String(capturedInit?.body))).toEqual({ title: "Side thread" });
		expect((thread as { id: string }).id).toBe("thread-chat-3");
	});

	it("deleteAgentChatSession DELETEs the exact scoped session route and returns the authoritative result", async () => {
		if (chatOwner.kind !== "chat") throw new Error("fixture must be a chat owner");
		respondWith(200, {
			deletedThreadId: "thread-chat-1",
			wasActive: true,
			sessions: [threadWire("thread-chat-2")],
			activeThread: threadWire("thread-chat-2"),
		});
		const result = await chatApi.deleteAgentChatSession(
			chatOwner.chatId, chatOwner.branchId, chatOwner.agentKind, "thread-chat-1",
		);
		expect(capturedUrl).toContain(`${chatBase()}/sessions/thread-chat-1`);
		expect(capturedInit?.method).toBe("DELETE");
		expect(result.deletedThreadId).toBe("thread-chat-1");
		expect(result.activeThread?.id).toBe("thread-chat-2");
	});

	it("deleteAgentChatSession preserves HTTP status and details.reason on RpcError", async () => {
		if (chatOwner.kind !== "chat") throw new Error("fixture must be a chat owner");
		respondWith(409, {
			error: {
				kind: "Conflict",
				message: "Stop the active generation in this session before deleting it.",
				details: { reason: "agent_run_active" },
			},
		});
		let caught: unknown;
		try {
			await chatApi.deleteAgentChatSession(
				chatOwner.chatId, chatOwner.branchId, chatOwner.agentKind, "thread-chat-1",
			);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(RpcError);
		expect((caught as InstanceType<typeof RpcError>).status).toBe(409);
		expect((caught as InstanceType<typeof RpcError>).reason).toBe("agent_run_active");
	});

	it("deleteSession capability is wired on all built-in AgentShell hosts", () => {
		expect(getAgentHost("sidechat-ooc").transport.deleteSession).toBeDefined();
		expect(getAgentHost("experience").transport.deleteSession).toBeDefined();
		expect(getAgentHost("script").transport.deleteSession).toBeDefined();
	});

	it("experience and script deleteSession routes target the script-owner DELETE endpoint and clear legacy experience drafts", async () => {
		const owner: AgentThreadOwner = { kind: "script", scriptId: "script-del-1" };
		const draftKey = "vt:experience-copilot-draft:thread-exp-1";
		const previousDraft = localStorage.getItem(draftKey);
		localStorage.setItem(draftKey, JSON.stringify({ _v: 2, activities: [], round: null }));
		try {
			respondWith(200, {
				deletedThreadId: "thread-exp-1",
				wasActive: false,
				sessions: [threadWire("thread-exp-2")],
				activeThread: threadWire("thread-exp-2"),
			});
			const expResult = await getAgentHost("experience").transport.deleteSession!(owner, "thread-exp-1");
			expect(capturedUrl).toContain("/api/experience-copilot/script/script-del-1/sessions/thread-exp-1");
			expect(capturedInit?.method).toBe("DELETE");
			expect(expResult.deletedThreadId).toBe("thread-exp-1");
			expect(localStorage.getItem(draftKey)).toBeNull();

			respondWith(200, {
				deletedThreadId: "thread-scr-1",
				wasActive: true,
				sessions: [],
				activeThread: null,
			});
			const scrResult = await getAgentHost("script").transport.deleteSession!(owner, "thread-scr-1");
			expect(capturedUrl).toContain("/api/experience-copilot/script/script-del-1/sessions/thread-scr-1");
			expect(capturedInit?.method).toBe("DELETE");
			expect(scrResult.activeThread).toBeNull();

			respondWith(200, { deletedThreadId: "t-a", wasActive: false, sessions: [], activeThread: null });
			await experienceApi.deleteExperienceCopilotSession("script-del-1", "t-a");
			expect(capturedUrl).toContain("/api/experience-copilot/script/script-del-1/sessions/t-a");
			expect(capturedInit?.method).toBe("DELETE");

			respondWith(200, { deletedThreadId: "t-b", wasActive: false, sessions: [], activeThread: null });
			await scriptApi.deleteScriptAgentSession("script-del-1", "t-b");
			expect(capturedUrl).toContain("/api/experience-copilot/script/script-del-1/sessions/t-b");
			expect(capturedInit?.method).toBe("DELETE");
		} finally {
			if (previousDraft === null) localStorage.removeItem(draftKey);
			else localStorage.setItem(draftKey, previousDraft);
		}
	});
});

describe("agent-chat-api — branch-sidechat fork pair (SC-21)", () => {
	it("getBranchSidechatSummary GETs the sidechat-summary route and returns the summary", async () => {
		if (chatOwner.kind !== "chat") throw new Error("fixture must be a chat owner");
		respondWith(200, { hasSessions: true, count: 2 });
		const summary = await chatApi.getBranchSidechatSummary(chatOwner.chatId, chatOwner.branchId);
		expect(capturedUrl).toContain(`/api/agent/chats/${chatOwner.chatId}/branches/${chatOwner.branchId}/sidechat-summary`);
		expect(capturedInit?.method ?? "GET").toBe("GET");
		expect(summary).toEqual({ hasSessions: true, count: 2 });
	});

	it("forkBranchSidechat POSTs the fork-sidechat route with the target branch", async () => {
		if (chatOwner.kind !== "chat") throw new Error("fixture must be a chat owner");
		respondWith(200, { copiedThreads: [{ threadId: "thread-new-1", agentKind: "sidechat-ooc" }] });
		const result = await chatApi.forkBranchSidechat(chatOwner.chatId, chatOwner.branchId, "branch-2");
		expect(capturedUrl).toContain(`/api/agent/chats/${chatOwner.chatId}/branches/${chatOwner.branchId}/fork-sidechat`);
		expect(capturedInit?.method).toBe("POST");
		expect(JSON.parse(String(capturedInit?.body))).toEqual({ targetBranchId: "branch-2" });
		expect(result.copiedThreads).toHaveLength(1);
	});
});

describe("agent host transport — a script owner calls the script routes", () => {
	it("getActiveThread maps { kind: \"script\", scriptId } to the script active route", async () => {
		respondWith(200, threadWire("thread-script-1"));
		const thread = await experienceTransport().getActiveThread(scriptOwner);
		expect(capturedUrl).toContain("/api/experience-copilot/script/script-1/active");
		expect(thread).not.toBeNull();
	});

	it("listSessions maps the script owner to the script sessions route", async () => {
		respondWith(200, [threadWire("thread-script-1")]);
		const sessions = await experienceTransport().listSessions(scriptOwner);
		expect(capturedUrl).toContain("/api/experience-copilot/script/script-1/sessions");
		expect(sessions).toHaveLength(1);
	});

	it("startSession maps the script owner to the script session route", async () => {
		respondWith(200, threadWire("thread-script-2"));
		const thread = await experienceTransport().startSession(scriptOwner);
		expect(capturedUrl).toContain("/api/experience-copilot/script/script-1/session");
		expect(capturedUrl.endsWith("/api/experience-copilot/script/script-1/session")).toBe(true);
		expect(capturedInit?.method).toBe("POST");
		expect(thread).not.toBeNull();
	});
});
