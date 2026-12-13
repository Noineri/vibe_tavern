/**
 * @module quota-service
 *
 * The quota poller: the only thing in the system that talks to a vendor's quota
 * endpoint. Fully automatic — there is deliberately no manual refresh route and
 * no user-editable endpoint anywhere in the feature. A profile is polled while
 * ANY of its toggles is on (notifications need fresh data even with display
 * off), and not at all otherwise.
 *
 * Per profile it owns exactly one timer. Each tick resolves the adapter, runs
 * every request the adapter asks for through the proxy-aware provider fetch,
 * normalizes, persists, and — for windowed providers — feeds the transition
 * state machine and emits whatever events the event ledger accepts as new.
 *
 * Raw vendor payloads never leave this module: they are parsed, normalized, and
 * dropped. Nothing is logged that could contain key material.
 */

import {
	PROVIDER_PROFILE_CHANGE_KIND,
	PROVIDER_QUOTA_ERROR_KIND,
	PROVIDER_QUOTA_EVENT_KIND,
	PROVIDER_QUOTA_EVENT_NAME,
	PROVIDER_QUOTA_KIND,
	isQuotaPollingEnabled,
	quotaPollIntervalMs,
	tag,
	type BalanceProviderQuotaSnapshot,
	type EventBus,
	type NoProviderQuotaSnapshot,
	type OpenRouterAccountBalance,
	type ProviderQuotaConfig,
	type ProviderQuotaErrorKind,
	type ProviderQuotaEvent,
	type QuotaTransitionState,
	type StoredProviderProfileRecord,
	type WindowedProviderQuotaConfig,
	type WindowedProviderQuotaSnapshot,
} from "@vibe-tavern/domain";
import { defaultQuotaConfigForKind, type QuotaStore } from "@vibe-tavern/db";
import type { ProviderProfileService } from "../providers/provider-profile-service.js";
import { resolveProviderFetchForProfile } from "../providers/provider-fetch-factory.js";
import type { ProviderFetch } from "../providers/provider-fetch-factory.js";
import { isOfficialOpenRouterApiBaseUrl } from "../providers/provider-transport.js";
import {
	isPollableCapability,
	isQuotaResponseJson,
	type QuotaCapabilityAdapter,
	type QuotaAccountBalanceReader,
	type QuotaNormalizedReading,
	type QuotaRequestResult,
	type QuotaRequestSpec,
	type QuotaResponseJson,
} from "./quota-capability-types.js";
import { resolveQuotaAdapter } from "./quota-registry.js";
import { evaluateWindowedQuotaTransitions } from "./quota-transitions.js";

const log = tag("quota");

/** Floor on any adapter's declared interval — nobody gets to hammer a vendor. */
export const QUOTA_MIN_POLL_INTERVAL_MS = 60_000;
export const QUOTA_DEFAULT_POLL_INTERVAL_MS = 300_000;
/** ±10% so a hundred profiles do not all fire on the same second after a restart. */
const JITTER_RATIO = 0.1;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 60 * 60 * 1000;

/** What changed about a profile, so the resync knows how much state to discard. */
export interface QuotaProfileChange {
	readonly presetChanged?: boolean;
	readonly endpointChanged?: boolean;
	readonly apiKeyChanged?: boolean;
	readonly deleted?: boolean;
}

export interface QuotaServiceDeps {
	readonly quota: QuotaStore;
	readonly profiles: Pick<ProviderProfileService, "getProviderProfileForQuota">;
	readonly events: EventBus;
	/** Proxy-aware transport resolution. Injectable so tests never touch the network. */
	readonly resolveFetch?: (profile: StoredProviderProfileRecord) => Promise<ProviderFetch | undefined>;
	readonly now?: () => Date;
	/** Jitter source. Injected in tests so schedules are exact. */
	readonly random?: () => number;
}

interface AccountPollSchedule {
	keyDue: number;
	balanceDue: number;
}

export class QuotaService {
	private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly failures = new Map<string, number>();
	private readonly pollGenerations = new Map<string, number>();
	private readonly accountSchedules = new Map<string, AccountPollSchedule>();
	private lifecycle: (() => void) | null = null;
	private running = false;

	constructor(private readonly deps: QuotaServiceDeps) {}

	/** Load persisted settings and schedule an immediate first poll for each active profile. */
	async start(): Promise<void> {
		this.running = true;

		// Profile edits reach us as a domain event, never as a call from the
		// providers module — that module must not know quota exists.
		// Return the resync promise so the event bus owns any rejection.
		this.lifecycle?.();
		this.lifecycle = this.deps.events.on("provider.profile.changed", (event) =>
			this.resyncProfile(event.profileId, {
				presetChanged: event.presetChanged,
				endpointChanged: event.endpointChanged,
				apiKeyChanged: event.apiKeyChanged,
				deleted: event.changeKind === PROVIDER_PROFILE_CHANGE_KIND.delete,
			}),
		);

		const settings = await this.deps.quota.listSettings();
		for (const record of settings) {
			if (isQuotaPollingEnabled(record.config)) this.schedule(record.providerProfileId, 0);
		}
		log.info("polling %d provider profile(s)", this.timers.size);
	}

	/** Cancel every timer and unsubscribe. After this the service makes no further requests. */
	stop(): void {
		this.running = false;
		this.lifecycle?.();
		this.lifecycle = null;
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
		this.failures.clear();
		this.accountSchedules.clear();
		for (const profileId of this.pollGenerations.keys()) this.bumpGeneration(profileId);
	}

	/** Timers currently armed. Test seam — a stopped service must report zero. */
	get pendingTimerCount(): number {
		return this.timers.size;
	}

	/**
	 * React to a profile edit or deletion.
	 *
	 * The rules follow what the stored state can still honestly claim: a preset
	 * or endpoint change may point at a different vendor entirely (drop the
	 * snapshot, install the new kind's default config, keeping the display
	 * toggle the user set); an API-key change points at a different ACCOUNT, so
	 * the old account's numbers and its notification history are meaningless.
	 */
	async resyncProfile(profileId: string, change: QuotaProfileChange = {}): Promise<void> {
		this.cancel(profileId);
		if (change.deleted) return;

		const profile = await this.deps.profiles.getProviderProfileForQuota(profileId);
		if (!profile) return;

		const capability = resolveQuotaAdapter(profile.providerPreset, profile.endpoint);
		const stored = await this.deps.quota.getSettings(profileId);

		if (stored && stored.config.kind !== capability.kind) {
			await this.deps.quota.upsertSettings(profileId, rebaseConfig(stored.config, capability.kind));
		}

		const explicitIdentityReset = Boolean(change.presetChanged || change.endpointChanged || change.apiKeyChanged);
		const storedSnapshot = explicitIdentityReset ? null : await this.deps.quota.getSnapshot(profileId);
		const revisionMismatch = hasKeyRevisionMismatch(storedSnapshot?.transitionState, profile);

		const identityChanged = explicitIdentityReset || revisionMismatch;
		if (identityChanged) {
			await this.deps.quota.deleteSnapshot(profileId);
		}
		if (change.apiKeyChanged || revisionMismatch) {
			// A different account may legitimately re-cross the same threshold.
			await this.deps.quota.deleteEvents(profileId);
		}

		const config = (await this.deps.quota.getSettings(profileId))?.config;
		if (this.running && config && isQuotaPollingEnabled(config)) this.schedule(profileId, 0);
	}

	private bumpGeneration(profileId: string): number {
		const next = (this.pollGenerations.get(profileId) ?? 0) + 1;
		this.pollGenerations.set(profileId, next);
		return next;
	}

	private isCurrentGeneration(profileId: string, generation: number): boolean {
		return this.running && (this.pollGenerations.get(profileId) ?? 0) === generation;
	}

	private cancel(profileId: string): void {
		this.bumpGeneration(profileId);
		const timer = this.timers.get(profileId);
		if (timer !== undefined) clearTimeout(timer);
		this.timers.delete(profileId);
		this.failures.delete(profileId);
		this.accountSchedules.delete(profileId);
	}

	private schedule(profileId: string, delayMs: number): void {
		if (!this.running) return;
		const existing = this.timers.get(profileId);
		if (existing !== undefined) clearTimeout(existing);
		const timer = setTimeout(() => {
			this.timers.delete(profileId);
			// The .catch is load-bearing: pollProfile's internal try/catch covers
			// only the fetch/apply phase, and its pre-try store calls
			// (profile lookup / getSettings / the no-capability snapshot
			// upsert) can reject too — a transient SQLITE_BUSY escaped exactly
			// this way on 2026-08-21 and the unhandled rejection killed the whole
			// server process. A poll failure is logged, never fatal.
			void this.pollProfile(profileId).catch((err: unknown) => {
				log.warn(
					"poll crashed for profile %s: %s",
					profileId,
					err instanceof Error ? err.message : String(err),
				);
			});
		}, delayMs);
		this.timers.set(profileId, timer);
	}

	private jittered(intervalMs: number): number {
		const random = this.deps.random ?? Math.random;
		const spread = intervalMs * JITTER_RATIO;
		return Math.round(intervalMs - spread + random() * spread * 2);
	}

	private backoffFor(profileId: string): number {
		const failures = this.failures.get(profileId) ?? 1;
		return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (failures - 1));
	}

	private nowIso(): string {
		return (this.deps.now?.() ?? new Date()).toISOString();
	}

	/**
	 * One poll. Never throws — every failure path records an error kind, backs
	 * off, and reschedules, because a poller that dies on a bad response stops
	 * being a poller.
	 */
	private async pollProfile(profileId: string): Promise<void> {
		if (!this.running) return;
		const generation = this.pollGenerations.get(profileId) ?? this.bumpGeneration(profileId);

		const profile = await this.deps.profiles.getProviderProfileForQuota(profileId);
		if (!this.isCurrentGeneration(profileId, generation)) return;
		if (!profile) {
			this.cancel(profileId);
			return;
		}

		const settings = await this.deps.quota.getSettings(profileId);
		if (!this.isCurrentGeneration(profileId, generation)) return;
		if (!settings || !isQuotaPollingEnabled(settings.config)) {
			this.cancel(profileId);
			return;
		}

		const capability = resolveQuotaAdapter(profile.providerPreset, profile.endpoint);
		if (!isPollableCapability(capability)) {
			// Synthesized metadata: no timestamp, no timer, no request.
			const snapshot: NoProviderQuotaSnapshot = {
				kind: PROVIDER_QUOTA_KIND.none,
				providerProfileId: profileId,
				reason: capability.reason,
			};
			await this.deps.quota.upsertSnapshot(profileId, { snapshot, transitionState: null, lastError: null });
			this.cancel(profileId);
			return;
		}

		const apiKey = profile.apiKey;
		if (!apiKey) {
			const delay = await this.recordFailure(profileId, PROVIDER_QUOTA_ERROR_KIND.auth, generation);
			if (delay !== undefined && this.isCurrentGeneration(profileId, generation)) this.schedule(profileId, delay);
			return;
		}

		const config = settings.config;
		const reader = capability.accountBalance;
		const spec = config.kind === PROVIDER_QUOTA_KIND.windowed && config.displayEnabled
			? reader?.buildRequest(profile.endpoint, apiKey)
			: undefined;
		const resolveFetch = this.deps.resolveFetch ?? resolveProviderFetchForProfile;
		let transport: Promise<ProviderFetch> | undefined;
		const getTransport = () => transport ??= Promise.resolve().then(() => resolveFetch(profile)).then((resolved) => resolved ?? fetch);
		if (reader && spec) {
			await this.pollWithAccountBalance(profileId, profile, capability, config, apiKey, generation, getTransport, reader, spec);
			return;
		}
		const delay = await this.pollKey(profileId, profile, capability, config, apiKey, generation, getTransport());
		if (delay !== undefined && this.isCurrentGeneration(profileId, generation)) this.schedule(profileId, delay);
	}

	private async pollWithAccountBalance(
		profileId: string,
		profile: StoredProviderProfileRecord,
		capability: QuotaCapabilityAdapter,
		config: ProviderQuotaConfig,
		apiKey: string,
		generation: number,
		getTransport: () => Promise<ProviderFetch>,
		reader: QuotaAccountBalanceReader,
		spec: QuotaRequestSpec,
	): Promise<void> {
		const now = Date.parse(this.nowIso());
		const schedule = this.accountSchedules.get(profileId) ?? { keyDue: now, balanceDue: now };
		this.accountSchedules.set(profileId, schedule);
		// Start both network reads straight away if due; serialize their writes so
		// either result can merge with the last known state of the other endpoint.
		const balance = now >= schedule.balanceDue
			? getTransport()
				.then((transport) => readSpec(transport, spec, capability.requestTimeoutMs, reader.read))
				.then((availableUsd) => ({ state: "fresh", availableUsd, observedAt: this.nowIso() }) as const,
					(error: unknown) => ({ state: "unavailable", transient: classifyError(error) !== PROVIDER_QUOTA_ERROR_KIND.auth }) as const)
			: null;
		if (now >= schedule.keyDue) {
			const delay = await this.pollKey(profileId, profile, capability, config, apiKey, generation, getTransport());
			if (delay === undefined) return;
			schedule.keyDue = Date.parse(this.nowIso()) + delay;
		}
		if (balance) {
			const reading = await balance;
			await this.applyAccountBalance(profileId, profile, capability, config, reading, generation);
			schedule.balanceDue = Date.parse(this.nowIso()) + this.jittered(pollIntervalOf(config));
		}
		if (this.isCurrentGeneration(profileId, generation)) {
			this.schedule(profileId, Math.max(0, Math.min(schedule.keyDue, schedule.balanceDue) - Date.parse(this.nowIso())));
		}
	}

	private async pollKey(
		profileId: string,
		profile: StoredProviderProfileRecord,
		capability: QuotaCapabilityAdapter,
		config: ProviderQuotaConfig,
		apiKey: string,
		generation: number,
		providerFetch: Promise<ProviderFetch>,
	): Promise<number | undefined> {
		try {
			const results = await this.executeRequests(capability, profile, apiKey, await providerFetch);
			if (!this.isCurrentGeneration(profileId, generation)) return;
			const reading = capability.normalize(results);
			const applied = await this.applyReading(profileId, capability, config, reading, profile, generation);
			if (!applied || !this.isCurrentGeneration(profileId, generation)) return;
			this.failures.delete(profileId);
			return this.jittered(pollIntervalOf(config));
		} catch (error) {
			if (!this.isCurrentGeneration(profileId, generation)) return;
			const kind = classifyError(error);
			log.warn("poll failed for profile %s (%s)", profileId, kind);
			return this.recordFailure(profileId, kind, generation);
		}
	}

	private async executeRequests(
		adapter: QuotaCapabilityAdapter,
		profile: StoredProviderProfileRecord,
		apiKey: string,
		providerFetch: ProviderFetch,
	): Promise<QuotaRequestResult[]> {
		const specs = adapter.buildRequests(profile.endpoint, apiKey);

		const results: QuotaRequestResult[] = [];
		for (const spec of specs) {
			results.push({ spec, json: await executeSpec(providerFetch, spec, adapter.requestTimeoutMs) });
		}
		return results;
	}

	private async applyAccountBalance(
		profileId: string,
		profile: StoredProviderProfileRecord,
		capability: QuotaCapabilityAdapter,
		config: ProviderQuotaConfig,
		reading: Exclude<OpenRouterAccountBalance, { state: "unavailable" }> | { state: "unavailable"; transient: boolean },
		generation: number,
	): Promise<void> {
		if (!this.isCurrentGeneration(profileId, generation)) return;
		const stored = await this.deps.quota.getSnapshot(profileId);
		if (!this.isCurrentGeneration(profileId, generation)) return;
		const keyRevision = keyRevisionOf(profile);
		const previous = stored?.snapshot?.kind === PROVIDER_QUOTA_KIND.windowed
			&& stored.snapshot.capabilityId === capability.id
			&& !hasKeyRevisionMismatch(stored.transitionState, profile) ? stored.snapshot : undefined;
		const lastBalance = stored?.transitionState?.keyRevision === keyRevision ? previous?.openRouterAccountBalance : undefined;
		const balance: OpenRouterAccountBalance = reading.state !== "unavailable"
			? reading
			: reading.transient && lastBalance && lastBalance.state !== "unavailable"
				? { ...lastBalance, state: "stale" }
				: { state: "unavailable" };
		// Do not re-stamp a key reading when only the account read completed.
		const snapshot: WindowedProviderQuotaSnapshot = {
			...(previous ?? {
				kind: PROVIDER_QUOTA_KIND.windowed,
				providerProfileId: profileId,
				capabilityId: capability.id,
				capabilityVersion: capability.version,
				observedAt: this.nowIso(),
				windows: [],
			}),
			openRouterAccountBalance: balance,
		};
		const baseline = stored?.transitionState?.keyRevision === keyRevision && previous
			? stored?.transitionState
			: undefined;
		const state = baseline ?? evaluateWindowedQuotaTransitions(null, { ...snapshot, windows: [] },
			asWindowedConfig(config), null, snapshot.observedAt).state;
		await this.deps.quota.upsertSnapshot(profileId, {
			snapshot,
			transitionState: keyRevision ? { ...state, keyRevision } : state,
			lastError: stored?.lastError ?? null,
		});
		if (this.isCurrentGeneration(profileId, generation)) {
			this.deps.events.emit(PROVIDER_QUOTA_EVENT_NAME.accountBalanceUpdated, { providerProfileId: profileId });
		}
	}

	/** Persist a fresh reading and emit whatever notifications it implies. */
	private async applyReading(
		profileId: string,
		adapter: QuotaCapabilityAdapter,
		config: ProviderQuotaConfig,
		reading: QuotaNormalizedReading,
		profile: StoredProviderProfileRecord,
		generation: number,
	): Promise<boolean> {
		const observedAt = this.nowIso();
		const stored = await this.deps.quota.getSnapshot(profileId);
		if (!this.isCurrentGeneration(profileId, generation)) return false;
		const keyRevision = keyRevisionOf(profile);

		if (adapter.kind === PROVIDER_QUOTA_KIND.balance) {
			if (!reading.balances || reading.balances.length === 0) {
				throw new Error(`Adapter ${adapter.id} is a balance adapter but reported no balances`);
			}
			const snapshot: BalanceProviderQuotaSnapshot = {
				kind: PROVIDER_QUOTA_KIND.balance,
				providerProfileId: profileId,
				capabilityId: adapter.id,
				capabilityVersion: adapter.version,
				observedAt,
				balances: reading.balances,
			};
			await this.deps.quota.upsertSnapshot(profileId, { snapshot, transitionState: null, lastError: null });
			return true;
		}

		const snapshot: WindowedProviderQuotaSnapshot = {
			kind: PROVIDER_QUOTA_KIND.windowed,
			providerProfileId: profileId,
			capabilityId: adapter.id,
			capabilityVersion: adapter.version,
			observedAt,
			windows: reading.windows ?? [],
			...(reading.balances && reading.balances.length > 0 ? { balances: reading.balances } : {}),
			...(reading.openRouterKey ? { openRouterKey: reading.openRouterKey } : {}),
			...(adapter.accountBalance && config.kind === PROVIDER_QUOTA_KIND.windowed && config.displayEnabled
				&& isOfficialOpenRouterApiBaseUrl(profile.endpoint)
				&& stored?.snapshot?.kind === PROVIDER_QUOTA_KIND.windowed
				&& stored.snapshot.capabilityId === adapter.id
				&& stored.transitionState?.keyRevision === keyRevision
				&& stored.snapshot.openRouterAccountBalance
				? { openRouterAccountBalance: stored.snapshot.openRouterAccountBalance } : {}),
		};

		const revisionMismatch = hasKeyRevisionMismatch(stored?.transitionState, profile);
		if (revisionMismatch) {
			await this.deps.quota.deleteEvents(profileId);
			if (!this.isCurrentGeneration(profileId, generation)) return false;
		}

		const previous = !revisionMismatch
			&& stored?.snapshot?.kind === PROVIDER_QUOTA_KIND.windowed
			&& stored.snapshot.providerProfileId === profileId
			&& stored.snapshot.capabilityId === adapter.id
			? stored.snapshot
			: null;

		const previousState = revisionMismatch ? null : (stored?.transitionState ?? null);

		// A response that arrived out of order must not rewrite newer memory.
		if (previous && previous.observedAt > observedAt) return true;

		const windowedConfig = asWindowedConfig(config);
		const { events, state } = evaluateWindowedQuotaTransitions(
			previous,
			snapshot,
			windowedConfig,
			previousState,
			observedAt,
		);
		const stateWithRevision: QuotaTransitionState = keyRevision
			? { ...state, keyRevision }
			: state;

		await this.deps.quota.upsertSnapshot(profileId, {
			snapshot,
			transitionState: stateWithRevision,
			lastError: null,
		});

		for (const event of events) {
			// The ledger is the restart dedupe: an id it has already seen must not
			// reach the bus a second time, however we got here.
			if (await this.deps.quota.recordEvent(event)) this.emit(event);
		}
		return true;
	}

	private emit(event: ProviderQuotaEvent): void {
		if (event.kind === PROVIDER_QUOTA_EVENT_KIND.lowRemaining) {
			this.deps.events.emit(PROVIDER_QUOTA_EVENT_NAME.lowRemaining, event);
			return;
		}
		this.deps.events.emit(PROVIDER_QUOTA_EVENT_NAME.windowReset, event);
	}

	/** Record the key error next to the existing snapshot and return its separate backoff. */
	private async recordFailure(profileId: string, kind: ProviderQuotaErrorKind, generation: number): Promise<number | undefined> {
		if (!this.isCurrentGeneration(profileId, generation)) return;
		const failures = (this.failures.get(profileId) ?? 0) + 1;
		this.failures.set(profileId, failures);

		const stored = await this.deps.quota.getSnapshot(profileId);
		if (!this.isCurrentGeneration(profileId, generation)) return;
		await this.deps.quota.upsertSnapshot(profileId, {
			snapshot: stored?.snapshot ?? null,
			transitionState: stored?.transitionState ?? null,
			lastError: kind,
		});

		// A rejected key will still be rejected in thirty seconds. Go straight to
		// the cap and wait for the user to fix it (an edit triggers a resync).
		return kind === PROVIDER_QUOTA_ERROR_KIND.auth ? BACKOFF_CAP_MS : this.backoffFor(profileId);
	}
}

function keyRevisionOf(profile: StoredProviderProfileRecord): string | undefined {
	return "keyRevision" in profile && typeof profile.keyRevision === "string"
		? profile.keyRevision
		: undefined;
}

function hasKeyRevisionMismatch(
	transitionState: QuotaTransitionState | null | undefined,
	profile: StoredProviderProfileRecord,
): boolean {
	const current = keyRevisionOf(profile);
	return transitionState?.keyRevision !== undefined && current !== undefined && transitionState.keyRevision !== current;
}

/**
 * How long until this profile's next poll.
 *
 * The user's configured period drives the schedule; the adapter's declared
 * `pollIntervalMs` is the suggestion a profile starts at (it is what the config
 * default is set to) and is reported by the capability route, not a second
 * scheduling authority. The hard one-minute floor still applies — the config
 * bounds already enforce it, and this re-states it against a hand-written row.
 */
function pollIntervalOf(config: ProviderQuotaConfig): number {
	return Math.max(QUOTA_MIN_POLL_INTERVAL_MS, quotaPollIntervalMs(config));
}

/** Keep a reading current through the latest normal poll and its request budget. */
export function isQuotaObservationFresh(
	observedAt: string,
	now: Date,
	config: ProviderQuotaConfig,
	requestTimeoutMs: number,
): boolean {
	const ageMs = now.getTime() - Date.parse(observedAt);
	const maxAgeMs = Math.round(pollIntervalOf(config) * (1 + JITTER_RATIO)) + requestTimeoutMs;
	return ageMs >= 0 && ageMs <= maxAgeMs;
}

/**
 * Config for a kind that changed under us. The display toggle and the poll
 * period are the user's stated intent ("show me this provider's numbers, this
 * often") and survive the change; the notification settings belong to the old
 * kind and do not.
 */
function rebaseConfig(previous: ProviderQuotaConfig, kind: ProviderQuotaConfig["kind"]): ProviderQuotaConfig {
	const fresh = defaultQuotaConfigForKind(kind);
	if (fresh.kind === PROVIDER_QUOTA_KIND.none) return fresh;
	if (previous.kind === PROVIDER_QUOTA_KIND.none) return fresh;
	return { ...fresh, displayEnabled: previous.displayEnabled, pollIntervalMinutes: previous.pollIntervalMinutes };
}

function asWindowedConfig(config: ProviderQuotaConfig): WindowedProviderQuotaConfig {
	if (config.kind === PROVIDER_QUOTA_KIND.windowed) return config;
	// The stored row disagrees with the adapter (a preset edit mid-flight).
	// Poll with the kind's defaults; the resync writes the real row right after.
	if (config.kind === PROVIDER_QUOTA_KIND.none) return defaultWindowedConfig();
	return {
		...defaultWindowedConfig(),
		displayEnabled: config.displayEnabled,
		pollIntervalMinutes: config.pollIntervalMinutes,
	};
}

function defaultWindowedConfig(): WindowedProviderQuotaConfig {
	const fallback = defaultQuotaConfigForKind(PROVIDER_QUOTA_KIND.windowed);
	if (fallback.kind !== PROVIDER_QUOTA_KIND.windowed) {
		throw new Error("defaultQuotaConfigForKind returned the wrong kind for 'windowed'");
	}
	return fallback;
}

/** Non-2xx and transport failures carry an error kind so the route can explain them. */
class QuotaRequestError extends Error {
	constructor(message: string, readonly kind: ProviderQuotaErrorKind) {
		super(message);
		this.name = "QuotaRequestError";
	}
}

function classifyError(error: unknown): ProviderQuotaErrorKind {
	if (error instanceof QuotaRequestError) return error.kind;
	// Everything else reaching here is an adapter refusing a body it cannot make
	// sense of (Zod issue, normalization throw, allowlist rejection).
	return PROVIDER_QUOTA_ERROR_KIND.schema;
}

async function executeSpec(
	providerFetch: ProviderFetch,
	spec: QuotaRequestSpec,
	timeoutMs: number,
): Promise<QuotaResponseJson> {
	return readSpec(providerFetch, spec, timeoutMs, async (response) => {
		const parsed: unknown = await response.json();
		if (!isQuotaResponseJson(parsed)) throw new Error("Quota response was not JSON");
		return parsed;
	});
}

async function readSpec<T>(
	providerFetch: ProviderFetch,
	spec: QuotaRequestSpec,
	timeoutMs: number,
	read: (response: Response) => Promise<T>,
): Promise<T> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await providerFetch(spec.url, {
			method: spec.method,
			headers: { ...spec.headers },
			...(spec.body === undefined ? {} : { body: spec.body }),
			...(spec.redirect === undefined ? {} : { redirect: spec.redirect }),
			signal: controller.signal,
		});
		if (response.status === 401 || response.status === 403) {
			throw new QuotaRequestError(`Quota request rejected with ${response.status}`, PROVIDER_QUOTA_ERROR_KIND.auth);
		}
		if (!response.ok) {
			throw new QuotaRequestError(`Quota request failed with ${response.status}`, PROVIDER_QUOTA_ERROR_KIND.http);
		}
		try {
			return await read(response);
		} catch {
			throw new QuotaRequestError("Quota response could not be read", PROVIDER_QUOTA_ERROR_KIND.schema);
		}
	} catch (error) {
		if (error instanceof QuotaRequestError) throw error;
		throw new QuotaRequestError(
			error instanceof Error ? error.message : "Quota request failed",
			PROVIDER_QUOTA_ERROR_KIND.network,
		);
	} finally {
		clearTimeout(timer);
	}
}
