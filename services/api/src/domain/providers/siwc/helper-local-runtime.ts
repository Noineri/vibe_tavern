import { createHash } from "node:crypto";
import { hostname } from "node:os";
import {
  SIWC_HELPER_PROTOCOL_VERSION as v, SIWC_HELPER_SOCKET_PATH, SIWC_HELPER_MAX_FRAME_BYTES,
  decodeSiwcHelperFrame, siwcHelperCommandSchema, siwcHelperEventSchema, siwcLocalHelperConnectSchema,
  type ProviderOAuthAccountSummary, type SiwcHelperCommand, type SiwcHelperEvent, type SiwcHelperFailure,
  type SiwcLocalHelperApproval, type SiwcLocalHelperConnected, type SiwcLocalHelperConnect, type SiwcLocalHelperOffer,
} from "@vibe-tavern/api-contracts";
import type { ProviderOAuthLink, ProviderOAuthStore } from "@vibe-tavern/db";
import { conflict, notFound, validation } from "../../../shared/errors.js";
import type { OpenAiPlanTokenManager } from "./openai-plan-tokens.js";
import type { AccountPlanCallRegistry, PlanCallHandle } from "./provider-oauth-account-service.js";
import { readSiwcHelperInstanceId } from "./helper-headless-runtime.js";
import { SIWC_HELPER_MAX_CONCURRENT_REQUESTS, SIWC_HELPER_MAX_SEEN_REQUEST_IDS } from "./helper-link.js";
import type { SiwcHelperProviderOperations } from "./helper-provider-events.js";

const MAX_CONNECTIONS = 64;
const HANDSHAKE_MS = 10_000;
const MAX_APPROVAL_MS = 5 * 60_000;
const UNAVAILABLE = "The private helper link could not be opened. Check the local SSH forward and request a fresh pairing code.";
const WRONG_BINDING = "This helper link does not match the selected ChatGPT account and remote installation.";

type Offer = Extract<SiwcHelperCommand, { kind: "offer" }>;
type Connection = {
  id: string;
  owner: string;
  accountId: string;
  expected: ProviderOAuthLink | null;
  socket: WebSocket;
  phase: "opening" | "offered" | "confirming" | "ready";
  offer?: Offer;
  expiresAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  tracker?: PlanCallHandle;
  offerResult: PromiseWithResolvers<Offer | null>;
  readyResult: PromiseWithResolvers<boolean>;
  active: Map<string, AbortController>;
  seen: Set<string>;
};

type LocalLinkStore = Pick<ProviderOAuthStore, "getLink" | "saveLink" | "revokeLink">;

export function createSiwcLocalHelper(deps: {
  dataDir: string;
  oauth: LocalLinkStore;
  listAccounts: () => Promise<readonly ProviderOAuthAccountSummary[]>;
  calls: AccountPlanCallRegistry;
  runAccountExclusive: OpenAiPlanTokenManager["runExclusively"];
  operations?: SiwcHelperProviderOperations;
}) {
  const connections = new Map<string, Connection>();
  let disposed = false;

  function alive(connection: Connection): boolean {
    return connections.get(connection.id) === connection;
  }

  function close(connection: Connection): void {
    if (!alive(connection)) return;
    connections.delete(connection.id);
    if (connection.timer !== undefined) clearTimeout(connection.timer);
    connection.tracker?.dispose();
    for (const controller of connection.active.values()) controller.abort();
    connection.active.clear();
    connection.offerResult.resolve(null);
    connection.readyResult.resolve(false);
    connection.socket.close();
  }

  function armTimeout(connection: Connection, ms: number): void {
    if (connection.timer !== undefined) clearTimeout(connection.timer);
    connection.timer = setTimeout(() => close(connection), ms);
  }

  function send(connection: Connection, frame: SiwcHelperEvent): boolean {
    if (!alive(connection) || connection.socket.readyState !== WebSocket.OPEN) return false;
    const message = JSON.stringify(frame);
    if (Buffer.byteLength(message) + connection.socket.bufferedAmount > SIWC_HELPER_MAX_FRAME_BYTES) return false;
    try {
      connection.socket.send(message);
      return true;
    } catch {
      return false;
    }
  }

  async function execute(connection: Connection, command: Extract<SiwcHelperCommand, { kind: "generate" | "list_models" | "check" }>): Promise<void> {
    const { linkId, epoch, requestId } = command;
    const key = { v, linkId, epoch, requestId } as const;
    if (connection.seen.has(requestId) || connection.seen.size >= SIWC_HELPER_MAX_SEEN_REQUEST_IDS ||
      connection.active.size >= SIWC_HELPER_MAX_CONCURRENT_REQUESTS) return close(connection);
    const controller = new AbortController();
    connection.seen.add(requestId);
    connection.active.set(requestId, controller);
    const reply = (event: SiwcHelperEvent) => {
      if (controller.signal.aborted || !alive(connection)) return;
      if (!siwcHelperEventSchema.safeParse(event).success || !send(connection, event)) close(connection);
    };
    const fail = (reason: SiwcHelperFailure) => reply({ ...key, kind: "failed", reason });
    try {
      const { operations } = deps;
      if (!operations) return fail("helper_unavailable");
      if (command.kind === "check") {
        const reason = await operations.check(connection.accountId);
        if (reason) fail(reason);
        else reply({ ...key, kind: "checked" });
      } else if (command.kind === "list_models") {
        const result = await operations.list(connection.accountId, controller.signal);
        if (typeof result === "string") fail(result);
        else reply({ ...key, kind: "models", models: result.models });
      } else {
        let sequence = 0;
        let completed = false;
        const reason = await operations.generate(connection.accountId, command.body, controller.signal, (event) => {
          if (completed) return;
          completed = event.type === "response.completed";
          reply({ ...key, kind: "response_event", sequence: sequence++, event });
        });
        if (!completed) fail(reason ?? "provider_unavailable");
      }
    } catch {
      fail("provider_unavailable");
    } finally {
      connection.active.delete(requestId);
    }
  }

  function receive(connection: Connection, data: unknown): void {
    if (!alive(connection)) return;
    const message = decodeSiwcHelperFrame(siwcHelperCommandSchema, data);
    if (message?.kind === "offer" && connection.phase === "opening") {
      const expected = connection.expected;
      if (message.reconnect !== (expected !== null) ||
        (expected && (message.linkId !== expected.id || message.instanceId !== expected.remoteInstanceId))) return close(connection);
      const expiresAt = Math.min(message.expiresAt, Date.now() + MAX_APPROVAL_MS);
      if (expiresAt <= Date.now()) return close(connection);
      connection.phase = "offered";
      connection.offer = message;
      connection.expiresAt = expiresAt;
      armTimeout(connection, expiresAt - Date.now());
      connection.offerResult.resolve(message);
      return;
    }
    if (message?.kind === "ready" && connection.phase === "confirming" &&
      message.linkId === connection.offer?.linkId && message.epoch === connection.offer?.epoch) {
      if (connection.timer !== undefined) clearTimeout(connection.timer);
      connection.phase = "ready";
      connection.readyResult.resolve(true);
      return;
    }
    if (connection.phase === "ready" && message && "requestId" in message &&
      message.linkId === connection.offer?.linkId && message.epoch === connection.offer?.epoch) {
      if (message.kind === "cancel") connection.active.get(message.requestId)?.abort();
      else void execute(connection, message);
      return;
    }
    close(connection);
  }

  function owned(owner: string, attemptId: string): Connection {
    const connection = connections.get(attemptId);
    if (!connection || connection.owner !== owner) throw notFound("Helper pairing attempt", "No active helper attempt matches this editor.");
    return connection;
  }

  async function requireReady(accountId: string): Promise<void> {
    const account = (await deps.listAccounts()).find((entry) => entry.accountId === accountId);
    if (!account) throw notFound("Provider OAuth account", "No saved OpenAI plan account matches this identifier.");
    if (account.readiness !== "ready") throw conflict("Connect a ChatGPT account with plan permission before linking a helper.");
  }

  async function requireOutgoing(linkId: string): Promise<ProviderOAuthLink & { localAccountId: string }> {
    const row = await deps.oauth.getLink(linkId);
    if (!row || row.localAccountId === null) throw notFound("Provider OAuth helper link", "No saved outgoing helper link matches this identifier.");
    return { ...row, localAccountId: row.localAccountId };
  }

  return {
    async connect(owner: string, input: SiwcLocalHelperConnect, signal?: AbortSignal): Promise<SiwcLocalHelperOffer> {
      if (!siwcLocalHelperConnectSchema.safeParse(input).success) throw validation("Expected an exact account, pairing code and numeric local forward port.");
      const { accountId, forwardPort, linkId, code } = input;
      const connection = await deps.runAccountExclusive(accountId, async () => {
        const expected = linkId === undefined ? null : await requireOutgoing(linkId);
        if (expected && (expected.localAccountId !== accountId || expected.revokedAt !== null)) throw conflict(WRONG_BINDING);
        await requireReady(accountId);
        const localId = await readSiwcHelperInstanceId(deps.dataDir);
        if (disposed || signal?.aborted || connections.size >= MAX_CONNECTIONS) throw conflict(UNAVAILABLE);
        if (linkId !== undefined && [...connections.values()].some((c) => c.expected?.id === linkId || c.offer?.linkId === linkId)) throw conflict("This helper link already has a connection or pending attempt.");
        // Never accept a destination from the browser; it supplies only the port of the external SSH forward.
        const target = `ws://127.0.0.1:${forwardPort}${SIWC_HELPER_SOCKET_PATH}`;
        const socket = new WebSocket(target);
        const entry: Connection = {
          id: crypto.randomUUID(), owner, accountId, expected, socket, phase: "opening",
          offerResult: Promise.withResolvers<Offer | null>(), readyResult: Promise.withResolvers<boolean>(),
          active: new Map(), seen: new Set(),
        };
        connections.set(entry.id, entry);
        entry.tracker = deps.calls.track(accountId, () => close(entry));
        armTimeout(entry, HANDSHAKE_MS);
        socket.addEventListener("close", () => close(entry));
        socket.addEventListener("error", () => close(entry));
        socket.addEventListener("message", (event) => receive(entry, event.data));
        socket.addEventListener("open", () => {
          const sourceId = createHash("sha256").update(localId).update("\0").update(accountId).digest("hex");
          const displayLabel = hostname().trim().slice(0, 256) || "Vibe Tavern helper";
          if (socket.url !== target || !send(entry, { v, kind: "pair", code, sourceId, displayLabel })) close(entry);
        }, { once: true });
        return entry;
      });
      const cancel = () => close(connection);
      if (signal?.aborted) cancel();
      else signal?.addEventListener("abort", cancel, { once: true });
      try {
        const offer = await connection.offerResult.promise;
        if (!offer || !alive(connection)) throw conflict(UNAVAILABLE);
        return { attemptId: connection.id, linkId: offer.linkId, instanceId: offer.instanceId, displayLabel: offer.displayLabel, expiresAt: connection.expiresAt ?? offer.expiresAt };
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
    },
    async approve(owner: string, attemptId: string, input: SiwcLocalHelperApproval): Promise<SiwcLocalHelperConnected> {
      const connection = owned(owner, attemptId);
      const offer = connection.offer;
      if (!offer || connection.phase !== "offered" || input.accountId !== connection.accountId ||
        input.instanceId !== offer.instanceId || input.allowPromptTransfer !== true) throw conflict(WRONG_BINDING);
      const admitted = await deps.runAccountExclusive(connection.accountId, async () => {
        if (!alive(connection) || connection.phase !== "offered" || (connection.expiresAt ?? 0) <= Date.now()) return false;
        await requireReady(connection.accountId);
        const stored = await deps.oauth.getLink(offer.linkId);
        if ((stored !== null) !== offer.reconnect ||
          (stored && (stored.revokedAt !== null || stored.localAccountId !== connection.accountId || stored.remoteInstanceId !== offer.instanceId))) throw conflict(WRONG_BINDING);
        if (!alive(connection) || (connection.expiresAt ?? 0) <= Date.now()) return false;
        await deps.oauth.saveLink({ id: offer.linkId, alias: offer.displayLabel, remoteInstanceId: offer.instanceId, localAccountId: connection.accountId });
        if (!alive(connection)) return false;
        connection.phase = "confirming";
        armTimeout(connection, Math.min(HANDSHAKE_MS, (connection.expiresAt ?? 0) - Date.now()));
        return send(connection, { v, kind: "approve", linkId: offer.linkId, epoch: offer.epoch, instanceId: offer.instanceId });
      });
      if (!admitted || !(await connection.readyResult.promise) || !alive(connection)) throw conflict(UNAVAILABLE);
      return { linkId: offer.linkId, connected: true };
    },
    async cancel(owner: string, attemptId: string): Promise<void> {
      const connection = owned(owner, attemptId);
      if (connection.phase === "confirming" || connection.phase === "ready") throw conflict("The helper approval has already been submitted.");
      close(connection);
    },
    async revokeLink(linkId: string): Promise<void> {
      const row = await requireOutgoing(linkId);
      await deps.runAccountExclusive(row.localAccountId, async () => {
        for (const connection of connections.values()) {
          if (connection.offer?.linkId === linkId || connection.expected?.id === linkId) close(connection);
        }
        await deps.oauth.revokeLink(linkId);
      });
    },
    isConnected(linkId: string): boolean {
      return [...connections.values()].some((connection) => connection.phase === "ready" && connection.offer?.linkId === linkId);
    },
    close(): void {
      disposed = true;
      for (const connection of connections.values()) close(connection);
    },
  };
}
