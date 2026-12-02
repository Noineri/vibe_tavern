import { readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  SIWC_HELPER_MAX_FRAME_BYTES, SIWC_HELPER_PROTOCOL_VERSION as v, SIWC_HELPER_SOCKET_PATH,
  decodeSiwcHelperFrame, siwcHelperCodeSchema, siwcHelperEventSchema, siwcHelperPortSchema,
  type ProviderOAuthLinkSummary, type SiwcHeadlessPairing, type SiwcHelperCommand,
} from "@vibe-tavern/api-contracts";
import type { ProviderOAuthStore } from "@vibe-tavern/db";
import { conflict, notFound } from "../../../shared/errors.js";
import { createSiwcHelperLinks, type SiwcHelperLease, type SiwcHelperPairingOffer } from "./helper-link.js";

const LISTEN_HOST = "127.0.0.1";
const MAX_PEERS = 64;
const FIRST_FRAME_TIMEOUT_MS = 10_000;
const LINK_CLOSED = 1008;
const INSTANCE_FILE = "siwc-helper-instance-id";

type Peer = Bun.ServerWebSocket<PeerState>;
interface PeerState {
  offer?: SiwcHelperPairingOffer;
  lease?: SiwcHelperLease;
  timer?: ReturnType<typeof setTimeout>;
  committing?: boolean;
}

type LinkStore = Pick<ProviderOAuthStore, "getLink" | "listLinks" | "saveLink" | "revokeLink" | "setLinkBackgroundConsent">;

/** Setting the private helper port explicitly selects headless SIWC. A malformed setting cannot enable direct OAuth instead. */
export function readSiwcHeadlessPort(raw: string | undefined, apiPort: number): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = siwcHelperPortSchema.safeParse(Number(raw));
  if (!/^\d{1,5}$/.test(raw) || !parsed.success || parsed.data === apiPort) {
    throw new Error("VIBE_TAVERN_SIWC_HELPER_PORT must be a valid port different from the application port.");
  }
  return parsed.data;
}

/** This public installation identifier is independent of OAuth's private host ID. */
export async function readSiwcHelperInstanceId(dataDir: string): Promise<string> {
  const path = join(dataDir, INSTANCE_FILE);
  const read = async () => siwcHelperCodeSchema.parse((await readFile(path, "utf8")).trim());
  try {
    return await read();
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw new Error("The local helper installation identity could not be read.");
  }
  const value = crypto.randomUUID();
  try {
    await writeFile(path, `${value}\n`, { flag: "wx", mode: 0o600 });
    return value;
  } catch (error) {
    if (hasCode(error, "EEXIST")) return read();
    throw new Error("The local helper installation identity could not be created.");
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export function hasForwardedHeaders(headers: Headers): boolean {
  for (const name of headers.keys()) if (name === "forwarded" || name.startsWith("x-forwarded-")) return true;
  return false;
}

function plain(status: number): Response {
  return new Response(null, { status, headers: { "Cache-Control": "no-store" } });
}

function send(peer: Peer, frame: SiwcHelperCommand): boolean {
  return peer.send(JSON.stringify(frame)) > 0;
}

export type SiwcHeadlessRuntime = Awaited<ReturnType<typeof startSiwcHeadlessRuntime>>;

/** The private listener is not mounted on Hono or any public-facing socket. It has no OAuth dependencies. */
export async function startSiwcHeadlessRuntime(opts: {
  dataDir: string; port: number; oauth: LinkStore; displayLabel?: string; now?: () => number;
}) {
  const instanceId = await readSiwcHelperInstanceId(opts.dataDir);
  const displayLabel = (opts.displayLabel ?? hostname()).trim().slice(0, 256) || "Vibe Tavern";
  const now = opts.now ?? Date.now;
  const links = createSiwcHelperLinks({ now });
  const peers = new Set<Peer>();
  const peersByLink = new Map<string, Peer>();
  let closed = false;

  function drop(peer: Peer): void {
    const state = peer.data;
    const owner = state.lease ?? state.offer;
    if (owner) {
      links.disconnect(owner);
      if (peersByLink.get(owner.linkId) === peer) peersByLink.delete(owner.linkId);
    }
    if (state.timer !== undefined) clearTimeout(state.timer);
    peers.delete(peer);
  }

  function closePeer(peer: Peer): void {
    drop(peer);
    peer.close(LINK_CLOSED, "Private helper link closed");
  }

  const socketData: PeerState = {};
  const server = Bun.serve({
    hostname: LISTEN_HOST, port: opts.port, development: false,
    fetch(req, s) {
      const url = new URL(req.url);
      if (url.pathname !== SIWC_HELPER_SOCKET_PATH || url.search) return plain(404);
      // A native client reaches this exact loopback path through the owner's SSH forward.
      // The forwarded local port may differ; Host alone never grants admission.
      if (closed || s.requestIP(req)?.address !== LISTEN_HOST || req.headers.has("origin") ||
        req.headers.has("sec-fetch-site") || hasForwardedHeaders(req.headers) ||
        !/^127\.0\.0\.1:\d{1,5}$/.test(req.headers.get("host") ?? "")) return plain(403);
      if (req.method !== "GET" || req.headers.get("upgrade")?.toLowerCase() !== "websocket") return plain(404);
      if (peers.size >= MAX_PEERS) return plain(503);
      if (s.upgrade(req, { data: {} })) return undefined;
      return plain(400);
    },
    websocket: {
      data: socketData,
      maxPayloadLength: SIWC_HELPER_MAX_FRAME_BYTES, backpressureLimit: SIWC_HELPER_MAX_FRAME_BYTES,
      closeOnBackpressureLimit: true, perMessageDeflate: false,
      open(peer) {
        if (closed || peers.size >= MAX_PEERS) return closePeer(peer);
        peers.add(peer);
        peer.data.timer = setTimeout(() => closePeer(peer), FIRST_FRAME_TIMEOUT_MS);
      },
      async message(peer, message) {
        if (!peers.has(peer)) return;
        const frame = decodeSiwcHelperFrame(siwcHelperEventSchema, message);
        if (!frame) return closePeer(peer);
        const state = peer.data;
        if (!state.offer && !state.lease) {
          if (frame.kind !== "pair") return closePeer(peer);
          const offer = links.claim(frame.code, { sourceId: frame.sourceId, displayLabel: frame.displayLabel });
          if (!offer) return closePeer(peer);
          state.offer = offer;
          peersByLink.set(offer.linkId, peer);
          if (state.timer !== undefined) clearTimeout(state.timer);
          state.timer = setTimeout(() => closePeer(peer), Math.max(0, offer.expiresAt - now()));
          if (!send(peer, { v, kind: "offer", linkId: offer.linkId, epoch: offer.epoch, instanceId, displayLabel,
            expiresAt: offer.expiresAt, reconnect: offer.reconnect })) closePeer(peer);
          return;
        }
        const offer = state.offer;
        if (!offer || state.committing || frame.kind !== "approve" || frame.instanceId !== instanceId || !links.canApprove(offer, frame)) return closePeer(peer);
        state.committing = true;
        try {
          const stored = await opts.oauth.getLink(offer.linkId);
          if (offer.reconnect ? stored?.revokedAt !== null || stored.localAccountId !== null || stored.remoteInstanceId !== offer.sourceId : stored !== null) {
            return closePeer(peer);
          }
          if (!links.canApprove(offer, frame)) return closePeer(peer);
          await opts.oauth.saveLink({ id: offer.linkId, alias: offer.displayLabel, remoteInstanceId: offer.sourceId, localAccountId: null });
          const lease = links.approve(offer, frame);
          if (!lease) return closePeer(peer);
          if (state.timer !== undefined) clearTimeout(state.timer);
          state.lease = lease;
          delete state.offer;
          if (!send(peer, { v, kind: "ready", linkId: lease.linkId, epoch: lease.epoch })) closePeer(peer);
        } catch {
          // Store/handshake diagnostics may contain input. Never serialize them.
          closePeer(peer);
        }
      },
      close: drop,
    },
  });

  async function incoming(linkId: string) {
    const row = await opts.oauth.getLink(linkId);
    if (!row || row.localAccountId !== null) throw notFound("Provider OAuth helper link", "No saved incoming helper link matches this identifier.");
    return row;
  }

  const port = server.port ?? opts.port;
  return {
    port,
    async issuePairing(linkId?: string): Promise<SiwcHeadlessPairing> {
      const row = linkId === undefined ? null : await incoming(linkId);
      if (row && row.revokedAt !== null) throw conflict("This helper link has been revoked.");
      const code = links.issue(row ? { linkId: row.id, sourceId: row.remoteInstanceId } : undefined);
      if (!code) throw conflict("A helper is already connected or an enrollment is pending.");
      return { ...code, helperPort: port, instanceId, displayLabel };
    },
    async revokeLink(linkId: string) {
      await incoming(linkId);
      links.revoke(linkId);
      const peer = peersByLink.get(linkId);
      if (peer) closePeer(peer);
      await opts.oauth.revokeLink(linkId);
    },
    async setBackgroundConsent(linkId: string, allowed: boolean) {
      await incoming(linkId);
      if ((await opts.oauth.setLinkBackgroundConsent(linkId, allowed)) === null) throw conflict("Background use requires an unrevoked helper link.");
    },
    async listLinks(): Promise<ProviderOAuthLinkSummary[]> {
      const rows = await opts.oauth.listLinks();
      return rows.filter((row) => row.localAccountId === null).map((row) => ({
        linkId: row.id, displayLabel: row.alias, backgroundConsent: row.backgroundConsentAt !== null,
        readiness: row.revokedAt !== null ? "helper_revoked" : links.getLease(row.id) ? "ready" : "helper_offline",
      }));
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      links.close();
      for (const peer of peers) closePeer(peer);
      await server.stop(true);
    },
  };
}
