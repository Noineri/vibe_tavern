import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import { COAUTHOR_TRANSPORT, GENERATION_MODE, PROVIDER_AUTH_KIND, PROVIDER_PLAN_BINDING_KIND, type StoredProviderProfileWithAuthorization } from "@vibe-tavern/domain";
import { ProviderAdapter } from "../src/api/adapters/provider-adapter.js";
import { createProviderRoutes } from "../src/api/routes/provider.js";
import { testOpenAiCompatChat } from "../src/domain/providers/openai-compat-adapter.js";
import { getOpenRouterEndpointsMirror, setOpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-lookup.js";
import { OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { testProviderChat, type TestChatResult } from "../src/domain/providers/provider-gateway.js";
import { getProviderFetchFactory, setProviderFetchFactory, type ProviderFetch } from "../src/domain/providers/provider-fetch-factory.js";
import { createProviderProfileService, type ProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";
import { makeProxyRow } from "./provider-boundary-test-builders.js";
import { strictTestDouble } from "./strict-test-double.js";
import { testFetch } from "./test-fetch-seam.js";

interface CapturedCall {
	url: string;
	method: string;
	redirect: RequestInit["redirect"];
	headers: Headers;
	rawBody: string | undefined;
}

const originalFactory = getProviderFetchFactory();
const originalFetch = globalThis.fetch;
const originalMirror = getOpenRouterEndpointsMirror();
const tempDirs: string[] = [];

beforeEach(() => {
	globalThis.fetch = originalFetch;
	setProviderFetchFactory(originalFactory);
	setOpenRouterEndpointsMirror(originalMirror);
});

afterAll(async () => {
	globalThis.fetch = originalFetch;
	setProviderFetchFactory(originalFactory);
	setOpenRouterEndpointsMirror(originalMirror);
	for (const dir of tempDirs) {
		await rm(dir, { recursive: true, force: true });
	}
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeRecorder(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>) {
	const calls: CapturedCall[] = [];
	const fn = testFetch(async (input, init) => {
		const url = input instanceof Request ? input.url : String(input);
		calls.push({
			url,
			method: init?.method ?? (input instanceof Request ? input.method : "GET"),
			redirect: init?.redirect,
			headers: new Headers(init?.headers),
			rawBody: typeof init?.body === "string" ? init.body : undefined,
		});
		return handler(url, init);
	});
	return { fetch: fn as ProviderFetch, calls };
}

function endpointsResponse(
	modelId: string,
	endpoints: Array<{ tag: string; provider_name?: string; service_tier?: string | null }>,
) {
	return Response.json({
		data: {
			id: modelId,
			endpoints: endpoints.map((ep) => ({
				tag: ep.tag,
				provider_name: ep.provider_name ?? "Provider",
				pricing: {},
				...(ep.service_tier !== undefined ? { service_tier: ep.service_tier } : {}),
			})),
		},
	});
}

function completionResponse(content = "Hi there!") {
	return Response.json({
		id: "chatcmpl-test",
		object: "chat.completion",
		created: 0,
		model: "tested",
		choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
	});
}

async function createDbHarness(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>, initialNow = 10_000) {
	const dir = await makeTempDir("vt-or-test-chat-");
	const now = initialNow;
	const recorder = makeRecorder(handler);
	setProviderFetchFactory({ resolveFetch: async () => recorder.fetch });
	const stores = await createStoreContainer(":memory:", dir);
	await stores.personas.ensureDefault();
	const service = createProviderProfileService(stores.providers, stores.proxies);
	const mirror = new OpenRouterEndpointsMirror(dir, () => new Date(now));
	const adapter = new ProviderAdapter(stores, service, mirror, () => now);
	const app = createProviderRoutes(adapter);
	return { dir, stores, service, mirror, adapter, app, calls: recorder.calls };
}

describe("OpenRouter saved profile Test Hello routing (ORR-23)", () => {
	test("honors the saved pin for the tested model distinct from defaultModel and leaves chat/profile state untouched", async () => {
		let currentReply = "Pinned Flex Hi";
		const { stores, app, calls } = await createDbHarness((url) => {
			if (url.endsWith("/models/openrouter/hydrogen/endpoints")) {
				return endpointsResponse("openrouter/hydrogen", [
					{ tag: "google-ai-studio/flex", service_tier: "flex" },
					{ tag: "google-ai-studio", service_tier: null },
				]);
			}
			if (url.endsWith("/models/google/gemini-2.5-pro/endpoints")) {
				return endpointsResponse("google/gemini-2.5-pro", [
					{ tag: "google-vertex/global", service_tier: null },
				]);
			}
			if (url.endsWith("/chat/completions")) {
				return completionResponse(currentReply);
			}
			return new Response("Not Found", { status: 404 });
		});

		const character = await stores.characters.create({ name: "Aria", firstMessage: "Welcome." });
		const chat = await stores.chats.createChat({ characterId: character.id, title: "Existing chat", promptPresetId: null });
		await stores.messages.addMessage({ chatId: chat.id, branchId: chat.activeBranchId, role: "user", authorType: "user", content: "Keep untouched" });

		const created = await app.request("/api/providers", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "OR Main",
				providerPreset: "openrouter",
				endpoint: "https://openrouter.ai/api/v1",
				apiKey: "sk-or-secret",
				defaultModel: "anthropic/claude-sonnet-5",
				openRouterModelPreferences: {
					"anthropic/claude-sonnet-5": { routeTag: "anthropic" },
					"openrouter/hydrogen": { routeTag: "google-ai-studio/flex" },
					"google/gemini-2.5-pro": { routeTag: "google-vertex/global" },
					"meta-llama/llama-4": { routeTag: null },
				},
			}),
		});
		expect(created.status).toBe(200);
		const profile = (await created.json()) as { id: string };
		const savedBefore = await stores.providers.getById(profile.id);

		// Populate the 2s picker dedupe window first; saved test-chat must still verify fresh catalogue state.
		const lookup = await app.request("/api/providers/openrouter-endpoints", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ context: "saved", profileId: profile.id, modelId: "openrouter/hydrogen" }),
		});
		expect(lookup.status).toBe(200);
		expect(calls).toHaveLength(1);

		const flexRes = await app.request(`/api/providers/${profile.id}/test-chat`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "openrouter/hydrogen" }),
		});
		expect(flexRes.status).toBe(200);
		expect(await flexRes.json()).toEqual({ success: true, reply: "Pinned Flex Hi" });

		expect(calls).toHaveLength(3);
		expect(calls[1]!.url).toBe("https://openrouter.ai/api/v1/models/openrouter/hydrogen/endpoints");
		expect(calls[1]!.redirect).toBe("error");
		expect(calls[1]!.headers.has("authorization")).toBe(false);

		expect(calls[2]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
		expect(calls[2]!.headers.get("authorization")).toBe("Bearer sk-or-secret");
		expect(calls[2]!.headers.get("http-referer")).toBeTruthy();
		expect(calls[2]!.headers.get("x-openrouter-title")).toBe("Vibe Tavern");
		expect(calls[2]!.headers.get("x-openrouter-categories")).toBe("roleplay,creative-writing");
		const flexBody = JSON.parse(calls[2]!.rawBody ?? "null") as Record<string, unknown>;
		expect(flexBody).toEqual({
			model: "openrouter/hydrogen",
			messages: [{ role: "user", content: "Hi" }],
			max_tokens: 64,
			stream: false,
			provider: { only: ["google-ai-studio/flex"], allow_fallbacks: false },
			service_tier: "flex",
		});
		expect(flexBody.models).toBeUndefined();
		expect(flexBody.route).toBeUndefined();

		// Standard pin with service_tier: null resolves to explicit "default", and explicit chat_completions honors it.
		currentReply = "Pinned Standard Hi";
		const stdRes = await app.request(`/api/providers/${profile.id}/test-chat`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "google/gemini-2.5-pro", transport: COAUTHOR_TRANSPORT.chatCompletions }),
		});
		expect(stdRes.status).toBe(200);
		expect(await stdRes.json()).toEqual({ success: true, reply: "Pinned Standard Hi" });
		expect(calls).toHaveLength(5);
		expect(calls[3]!.url).toBe("https://openrouter.ai/api/v1/models/google/gemini-2.5-pro/endpoints");
		expect(JSON.parse(calls[4]!.rawBody ?? "null")).toEqual({
			model: "google/gemini-2.5-pro",
			messages: [{ role: "user", content: "Hi" }],
			max_tokens: 64,
			stream: false,
			provider: { only: ["google-vertex/global"], allow_fallbacks: false },
			service_tier: "default",
		});

		// Auto models (explicit null routeTag or absent from preferences) preserve the existing Auto wire without /endpoints lookup.
		currentReply = "Auto Hi";
		for (const autoModel of ["meta-llama/llama-4", "openai/gpt-4o"]) {
			const beforeCalls = calls.length;
			const autoRes = await app.request(`/api/providers/${profile.id}/test-chat`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: autoModel }),
			});
			expect(autoRes.status).toBe(200);
			expect(await autoRes.json()).toEqual({ success: true, reply: "Auto Hi" });
			expect(calls).toHaveLength(beforeCalls + 1);
			expect(calls.at(-1)!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
			const autoBody = JSON.parse(calls.at(-1)!.rawBody ?? "null") as Record<string, unknown>;
			expect(autoBody).toEqual({
				model: autoModel,
				messages: [{ role: "user", content: "Hi" }],
				max_tokens: 64,
				stream: false,
			});
			expect(autoBody.provider).toBeUndefined();
			expect(autoBody.service_tier).toBeUndefined();
			expect(calls.at(-1)!.headers.get("x-openrouter-title")).toBe("Vibe Tavern");
		}

		// Chat/branch/message/profile state stayed untouched.
		expect(await stores.providers.getById(profile.id)).toEqual(savedBefore);
		expect(await stores.chats.getById(chat.id)).toEqual(chat);
		const branchMessages = await stores.messages.getMessages(chat.activeBranchId);
		expect(branchMessages).toHaveLength(1);
		expect(branchMessages[0]!.content).toBe("Keep untouched");
	});

	test("fails closed before inference on missing/ambiguous/stale tags, bad connections, unsupported models, responses transport, or missing mirror", async () => {
		let endpointMode: "valid" | "missing" | "ambiguous" | "offline" = "valid";
		let chatStatus = 200;
		const { mirror, app, calls } = await createDbHarness((url) => {
			if (url.endsWith("/endpoints")) {
				if (endpointMode === "offline") return new Response("Unavailable", { status: 503 });
				if (endpointMode === "missing") return endpointsResponse("vendor/model", [{ tag: "other/tag", service_tier: null }]);
				if (endpointMode === "ambiguous") {
					return endpointsResponse("vendor/model", [
						{ tag: "google-vertex", service_tier: null },
						{ tag: "google-vertex/global", service_tier: null },
					]);
				}
				return endpointsResponse("vendor/model", [{ tag: "google-vertex", service_tier: null }]);
			}
			if (url.endsWith("/chat/completions")) {
				if (chatStatus !== 200) return Response.json({ error: { message: "upstream rejected pin" } }, { status: chatStatus });
				return completionResponse("OK");
			}
			return new Response("Unexpected", { status: 500 });
		});

		const created = await app.request("/api/providers", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "OR Fails",
				providerPreset: "openrouter",
				endpoint: "https://openrouter.ai/api/v1",
				apiKey: "sk-or-secret",
				defaultModel: "vendor/model",
				openRouterModelPreferences: { "vendor/model": { routeTag: "google-vertex" } },
			}),
		});
		const { id: profileId } = (await created.json()) as { id: string };

		// Prime valid snapshot on disk first, then verify an offline refresh does NOT authorize it.
		expect((await (await app.request(`/api/providers/${profileId}/test-chat`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "vendor/model" }),
		})).json()) as TestChatResult).toEqual({ success: true, reply: "OK" });
		expect((await mirror.getStatus("vendor/model")).snapshot).not.toBeNull();

		for (const mode of ["missing", "ambiguous", "offline"] as const) {
			endpointMode = mode;
			const before = calls.length;
			const res = await app.request(`/api/providers/${profileId}/test-chat`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ model: "vendor/model" }),
			});
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ success: false, error: "OpenRouter pin unavailable; refresh, reselect, or use Auto." });
			expect(calls).toHaveLength(before + 1);
			expect(calls.at(-1)!.url).toBe("https://openrouter.ai/api/v1/models/vendor/model/endpoints");
		}

		// Explicit Responses transport with a saved pin fails closed with zero requests.
		endpointMode = "valid";
		const beforeResponses = calls.length;
		const respRes = await app.request(`/api/providers/${profileId}/test-chat`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "vendor/model", transport: COAUTHOR_TRANSPORT.responses }),
		});
		expect(respRes.status).toBe(200);
		expect(await respRes.json()).toEqual({ success: false, error: "OpenRouter pin unavailable; refresh, reselect, or use Auto." });
		expect(calls).toHaveLength(beforeResponses);

		// Upstream rejection returns failure honestly without falling back to Auto.
		chatStatus = 400;
		const beforeUpstream = calls.length;
		const upstreamRes = await app.request(`/api/providers/${profileId}/test-chat`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "vendor/model" }),
		});
		expect(upstreamRes.status).toBe(200);
		expect(await upstreamRes.json()).toMatchObject({ success: false, error: expect.stringContaining("400") });
		expect(calls).toHaveLength(beforeUpstream + 2);
		expect(JSON.parse(calls.at(-1)!.rawBody ?? "null")).toMatchObject({
			provider: { only: ["google-vertex"], allow_fallbacks: false },
			service_tier: "default",
		});

		// Unsupported connections/models (http, completion mode, anthropic preset, plan auth, openrouter/auto) fail preflight with zero HTTP calls.
		chatStatus = 200;
		const badRecorder = makeRecorder(() => new Response("Should not run", { status: 500 }));
		setProviderFetchFactory({ resolveFetch: async () => badRecorder.fetch });
		const badCases: StoredProviderProfileWithAuthorization[] = [
			makeProviderProfileRow({ endpoint: "http://openrouter.ai/api/v1", providerPreset: "openrouter", apiKey: "k", openRouterModelPreferences: { "vendor/model": { routeTag: "tag" } } }),
			makeProviderProfileRow({ endpoint: "https://openrouter.ai/api/v1", providerPreset: "openrouter", generationMode: GENERATION_MODE.completion, apiKey: "k", openRouterModelPreferences: { "vendor/model": { routeTag: "tag" } } }),
			makeProviderProfileRow({ endpoint: "https://openrouter.ai/api/v1", providerPreset: "anthropic", apiKey: "k", openRouterModelPreferences: { "vendor/model": { routeTag: "tag" } } }),
			{
				...makeProviderProfileRow({ endpoint: "https://openrouter.ai/api/v1", providerPreset: "openrouter", openRouterModelPreferences: { "vendor/model": { routeTag: "tag" } } }),
				authorization: { authKind: PROVIDER_AUTH_KIND.chatgptPlan, planBinding: { kind: PROVIDER_PLAN_BINDING_KIND.local, accountId: "acc_1" } },
			},
			makeProviderProfileRow({ endpoint: "https://openrouter.ai/api/v1", providerPreset: "openrouter", apiKey: "k", openRouterModelPreferences: { "openrouter/auto": { routeTag: "tag" } } }),
		];
		for (const row of badCases) {
			const model = Object.keys(row.openRouterModelPreferences ?? {})[0]!;
			const stores = strictTestDouble<StoreContainer>({ providers: { getById: async () => row }, proxies: {} }, "bad-connection stores");
			const badAdapter = new ProviderAdapter(stores, strictTestDouble<ProviderProfileService>({}, "unused"), mirror);
			expect(await badAdapter.testProviderChatByProfile(row.id, model)).toEqual({
				success: false,
				error: "OpenRouter pin unavailable; refresh, reselect, or use Auto.",
			});
		}
		expect(badRecorder.calls).toHaveLength(0);

		// Missing mirror also fails closed before any chat request.
		setOpenRouterEndpointsMirror(undefined);
		const validRow = makeProviderProfileRow({
			endpoint: "https://openrouter.ai/api/v1",
			providerPreset: "openrouter",
			apiKey: "k",
			openRouterModelPreferences: { "vendor/model": { routeTag: "tag" } },
		});
		const noMirrorStores = strictTestDouble<StoreContainer>({ providers: { getById: async () => validRow }, proxies: {} }, "no-mirror stores");
		const noMirrorAdapter = new ProviderAdapter(noMirrorStores, strictTestDouble<ProviderProfileService>({}, "unused"));
		expect(await noMirrorAdapter.testProviderChatByProfile(validRow.id, "vendor/model")).toEqual({
			success: false,
			error: "OpenRouter pin unavailable; endpoint catalogue is not ready.",
		});
		expect(badRecorder.calls).toHaveLength(0);
	});

	test("uses the resolved profile proxy for both catalogue refresh and test chat, with zero direct fallback", async () => {
		const root = await makeTempDir("vt-or-test-proxy-");
		const directRecorder = makeRecorder(() => new Response("Direct should not run", { status: 500 }));
		globalThis.fetch = directRecorder.fetch;

		const proxyRecorder = makeRecorder((url) => {
			if (url.endsWith("/endpoints")) {
				return endpointsResponse("vendor/model", [{ tag: "provider/flex", service_tier: "flex" }]);
			}
			return completionResponse("Proxied pin OK");
		});
		setProviderFetchFactory({
			resolveFetch: async (policy) => {
				if (policy.proxyMode === "proxy" && policy.proxyId === "proxy_1") return proxyRecorder.fetch;
				throw new Error("Proxy unavailable");
			},
		});

		const pinnedRow = makeProviderProfileRow({
			id: "or_proxy",
			endpoint: "https://openrouter.ai/api/v1",
			providerPreset: "openrouter",
			apiKey: "sk-or-proxy",
			proxyMode: "proxy",
			proxyId: "proxy_1",
			openRouterModelPreferences: { "vendor/model": { routeTag: "provider/flex" } },
		});
		const stores = strictTestDouble<StoreContainer>(
			{
				providers: { getById: async (id) => (id === "or_proxy" ? pinnedRow : id === "or_missing" ? { ...pinnedRow, id: "or_missing", proxyId: "missing" } : null) },
				proxies: { getById: async (id) => (id === "proxy_1" ? makeProxyRow({ id: "proxy_1" }) : null) },
			},
			"proxy stores",
		);
		const adapter = new ProviderAdapter(stores, strictTestDouble<ProviderProfileService>({}, "unused"), new OpenRouterEndpointsMirror(root));
		const res = await adapter.testProviderChatByProfile("or_proxy", "vendor/model");
		expect(res).toEqual({ success: true, reply: "Proxied pin OK" });
		expect(directRecorder.calls).toHaveLength(0);
		expect(proxyRecorder.calls).toHaveLength(2);
		expect(proxyRecorder.calls[0]!.url).toBe("https://openrouter.ai/api/v1/models/vendor/model/endpoints");
		expect(JSON.parse(proxyRecorder.calls[1]!.rawBody ?? "null")).toMatchObject({
			model: "vendor/model",
			provider: { only: ["provider/flex"], allow_fallbacks: false },
			service_tier: "flex",
		});

		await expect(adapter.testProviderChatByProfile("or_missing", "vendor/model")).rejects.toThrow("Proxy unavailable");
		expect(directRecorder.calls).toHaveLength(0);
		expect(proxyRecorder.calls).toHaveLength(2);
	});

	test("keeps draft probes, draft test-chat, and saved non-OpenRouter tests on the existing wire", async () => {
		const { stores, app, calls } = await createDbHarness((url) => {
			if (url.endsWith("/models")) return Response.json({ data: [{ id: "openrouter/hydrogen" }] });
			if (url.endsWith("/chat/completions")) return completionResponse("Unpinned OK");
			return new Response("Unexpected", { status: 404 });
		});

		const orCreated = await app.request("/api/providers", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "OR Saved",
				providerPreset: "openrouter",
				endpoint: "https://openrouter.ai/api/v1",
				apiKey: "sk-or",
				defaultModel: "openrouter/hydrogen",
				openRouterModelPreferences: { "openrouter/hydrogen": { routeTag: "google-ai-studio/flex" } },
			}),
		});
		const { id: orId } = (await orCreated.json()) as { id: string };

		// Draft connection probe (/api/providers/test) remains unchanged even when referencing the saved profile id.
		const probeRes = await app.request("/api/providers/test", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				providerProfileId: orId,
				endpoint: "https://openrouter.ai/api/v1",
				providerType: "openai_compat",
			}),
		});
		expect(probeRes.status).toBe(200);
		expect(await probeRes.json()).toEqual({ success: true, modelCount: 1 });
		expect(calls).toHaveLength(1);
		expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/models");

		// Draft test-chat (/api/providers/test-chat) stays untouched and never claims an unsaved/endpoint probe proved a pin.
		const draftChatRes = await app.request("/api/providers/test-chat", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				baseUrl: "https://openrouter.ai/api/v1",
				apiKey: "sk-draft",
				model: "openrouter/hydrogen",
				providerType: "openrouter",
			}),
		});
		expect(draftChatRes.status).toBe(200);
		expect(await draftChatRes.json()).toEqual({ success: true, reply: "Unpinned OK" });
		expect(calls).toHaveLength(2);
		expect(calls[1]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
		expect(JSON.parse(calls[1]!.rawBody ?? "null")).toEqual({
			model: "openrouter/hydrogen",
			messages: [{ role: "user", content: "Hi" }],
			max_tokens: 64,
			stream: false,
		});

		// Saved non-OpenRouter profile skips OR routing and attribution even if stale preference entries exist on the row.
		const nonOr = await stores.providers.create({
			name: "Local OpenAI Compat",
			providerPreset: "openai",
			endpoint: "http://127.0.0.1:11434/v1",
			apiKey: "local-key",
			defaultModel: "local/model",
			openRouterModelPreferences: { "local/model": { routeTag: "google-ai-studio/flex" } },
		});
		const nonOrRes = await app.request(`/api/providers/${nonOr.id}/test-chat`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ model: "local/model" }),
		});
		expect(nonOrRes.status).toBe(200);
		expect(await nonOrRes.json()).toEqual({ success: true, reply: "Unpinned OK" });
		expect(calls).toHaveLength(3);
		expect(calls[2]!.url).toBe("http://127.0.0.1:11434/v1/chat/completions");
		expect(calls[2]!.headers.has("http-referer")).toBe(false);
		expect(calls[2]!.headers.has("x-openrouter-title")).toBe(false);
		expect(JSON.parse(calls[2]!.rawBody ?? "null")).toEqual({
			model: "local/model",
			messages: [{ role: "user", content: "Hi" }],
			max_tokens: 64,
			stream: false,
		});
	});

	test("provider-gateway and openai-compat seams reject mismatched or non-OpenRouter pins fail-closed", async () => {
		const recorder = makeRecorder(() => completionResponse("Seam OK"));
		const validPin = {
			model: "vendor/m",
			provider: { only: ["provider/flex"] as [string], allow_fallbacks: false as const },
			service_tier: "flex" as const,
		};

		const ok = await testProviderChat({
			baseUrl: "https://openrouter.ai/api/v1",
			apiKey: "sk-or",
			model: "vendor/m",
			providerType: "openrouter",
			openRouterPin: validPin,
			fetch: recorder.fetch,
		});
		expect(ok).toEqual({ success: true, reply: "Seam OK" });
		expect(recorder.calls).toHaveLength(1);
		expect(JSON.parse(recorder.calls[0]!.rawBody ?? "null")).toEqual({
			model: "vendor/m",
			messages: [{ role: "user", content: "Hi" }],
			max_tokens: 64,
			stream: false,
			provider: { only: ["provider/flex"], allow_fallbacks: false },
			service_tier: "flex",
		});

		const rejected = [
			testProviderChat({ baseUrl: "https://openrouter.ai/api/v1", apiKey: "k", model: "vendor/m", providerType: "anthropic", openRouterPin: validPin, fetch: recorder.fetch }),
			testProviderChat({ baseUrl: "https://openrouter.ai/api/v1", apiKey: "k", model: "vendor/m", providerType: "llamacpp", openRouterPin: validPin, fetch: recorder.fetch }),
			testProviderChat({ baseUrl: "https://api.openai.com/v1", apiKey: "k", model: "vendor/m", providerType: "openai", openRouterPin: validPin, fetch: recorder.fetch }),
			testProviderChat({ baseUrl: "https://openrouter.ai/api/v1", apiKey: "k", model: "other/m", providerType: "openrouter", openRouterPin: validPin, fetch: recorder.fetch }),
			testOpenAiCompatChat({ baseUrl: "http://openrouter.ai/api/v1", apiKey: "k", model: "vendor/m", openRouterPin: validPin, fetch: recorder.fetch }),
			testOpenAiCompatChat({
				baseUrl: "https://openrouter.ai/api/v1",
				apiKey: "k",
				model: "vendor/m",
				openRouterPin: { model: "vendor/m", provider: { only: [""], allow_fallbacks: false }, service_tier: "default" },
				fetch: recorder.fetch,
			}),
		];
		for (const result of await Promise.all(rejected)) {
			expect(result).toEqual({ success: false, error: "OpenRouter pin unavailable; refresh, reselect, or use Auto." });
		}
		expect(recorder.calls).toHaveLength(1);
	});
});
