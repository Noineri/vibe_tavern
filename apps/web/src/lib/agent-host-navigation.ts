import { brandId, type AgentThreadOwner, type ChatId, type ChatBranchId } from "@vibe-tavern/domain";
import { useBuildNavigationStore } from "../stores/build-navigation-store.js";
import { useCharacterStore } from "../stores/character-store.js";
import { useNavigationStore } from "../stores/navigation-store.js";
import { useChatStore } from "../stores/chat-store.js";
import { useSnapshotStore } from "../stores/snapshot-store.js";
import { useSidechatOpenStore } from "../stores/sidechat-open-store.js";
import { useSidechatMobileStore } from "../stores/sidechat-mobile-store.js";
import { switchChatAction, switchModeAction, activateBranchAction } from "../stores/api-actions/chat-actions.js";
import { coauthorReviews } from "./coauthor-draft.js";
import { agentOwnerKey, getAgentHost } from "./agent-host-registry.js";
import { SIDECHAT_AGENT_KIND, selectSidechatServedChatModes } from "../api/agent-kind-served-modes.js";
import { useBootstrapStore } from "../stores/api-actions/bootstrap-actions.js";
import { useSidechatQuoteStore, type SidechatQuoteScope, type SidechatQuoteState } from "../stores/sidechat-quote-store.js";
import type { SidechatQuoteInput } from "./sidechat-quote.js";

/** One derivation shared with the sidechat host, preserving its historical export. */
export function selectSidechatOwner(activeChat: { id: string } | null, activeBranch: { id: string } | null): AgentThreadOwner | null {
  if (activeChat === null || activeBranch === null) return null;
  return { kind: "chat", chatId: activeChat.id, branchId: activeBranch.id, agentKind: SIDECHAT_AGENT_KIND };
}

export interface SidechatQuoteDestination {
  readonly owner: AgentThreadOwner;
  readonly revision: number;
  readonly scope: SidechatQuoteScope | null;
}

function currentQuoteOwner(): AgentThreadOwner | null {
  const snapshot = useSnapshotStore.getState();
  if (snapshot.activeChat?.id !== useChatStore.getState().activeChatId || snapshot.activeBranch?.chatId !== snapshot.activeChat?.id) return null;
  const modes = selectSidechatServedChatModes(useBootstrapStore.getState().data?.agentKindSettings);
  return snapshot.activeChat && modes.includes(snapshot.activeChat.mode)
    ? selectSidechatOwner(snapshot.activeChat, snapshot.activeBranch) : null;
}

/** Read-only capture. A missing session is an unresolved intent, not a reason
 * to create/activate a session or replace the composer's local draft. */
export function captureSidechatQuoteDestination(): SidechatQuoteDestination | null {
  const owner = currentQuoteOwner();
  const lifecycle = getAgentHost(SIDECHAT_AGENT_KIND).sessionLifecycle;
  if (owner === null || lifecycle === undefined) return null;
  const scope = useSidechatQuoteStore.getState().scope;
  if (scope !== null && scope.ownerKey !== agentOwnerKey(owner)) return null;
  return Object.freeze({ owner: Object.freeze(owner), revision: lifecycle.ownership.getSnapshot(), scope });
}

let composerDraft: { scope: SidechatQuoteScope; read: () => string } | null = null;

/** One mounted reader, no draft-text cache or per-owner map. Cleanup can
 * release only its own registration; an old remount cannot erase a successor. */
export function registerSidechatComposerDraft(owner: AgentThreadOwner, threadId: string | null, read: () => string): () => void {
  const scope = useSidechatQuoteStore.getState().scope;
  if (scope === null || scope.ownerKey !== agentOwnerKey(owner) || scope.threadId !== threadId || threadId === null) return () => {};
  const binding = { scope, read };
  composerDraft = binding;
  return () => { if (composerDraft === binding) composerDraft = null; };
}

/** One canonical owner/revision/exact-scope authority for routing and sends. */
export function ownsQuoteDestination(destination: SidechatQuoteDestination, scope: SidechatQuoteScope | null): boolean {
  const current = currentQuoteOwner();
  return current !== null && agentOwnerKey(current) === agentOwnerKey(destination.owner)
    && getAgentHost(SIDECHAT_AGENT_KIND).sessionLifecycle?.ownership.getSnapshot() === destination.revision
    && useSidechatQuoteStore.getState().scope === scope;
}

type QuoteRouteResult = ReturnType<SidechatQuoteState["stage"]> | { ok: false; reason: "navigation" };

/** Freeze/stage synchronously BEFORE opening a hidden pane can move focus or
 * resolve a session. Only the already-current owner may use this path. */
export async function routeSidechatSelectionQuote(destination: SidechatQuoteDestination, input: SidechatQuoteInput): Promise<QuoteRouteResult> {
  if (!ownsQuoteDestination(destination, destination.scope) || destination.owner.kind !== "chat") return { ok: false, reason: "scope" };
  const source = input.source;
  if (source.kind === "rp"
    ? source.chatId !== destination.owner.chatId || source.branchId !== destination.owner.branchId
    : source.threadId !== destination.scope?.threadId) return { ok: false, reason: "scope" };
  const store = useSidechatQuoteStore.getState();
  const scope = destination.scope ?? store.activate(agentOwnerKey(destination.owner), null);
  const typedText = composerDraft?.scope === scope ? composerDraft.read() : "";
  const staged = store.stage(scope, input, typedText);
  if (!staged.ok) return staged;
  if (!ownsQuoteDestination(destination, scope)) return { ok: false, reason: "scope" };
  try {
    await openSidechatAgent(destination.owner);
    return staged;
  } catch {
    // The saved selection remains pending; navigation failure is not delivery.
    return { ok: false, reason: "navigation" };
  }
}

/** Use the existing Build intent path, not a second editor or direct DOM jump.
 * Both buffer editors already show their assistant whenever an entity opens. */
export async function openBuildAgent(kind: "experience" | "script", owner: AgentThreadOwner): Promise<void> {
  if (owner.kind !== "script") throw new Error("A buffer assistant requires a script owner");
  await switchModeAction("build");
  useBuildNavigationStore.getState().requestAgentOpen(kind, owner.scriptId);
  useCharacterStore.getState().setBuildTab(kind === "experience" ? "experience" : "lorebook");
}

export async function openSidechatAgent(owner: AgentThreadOwner): Promise<void> {
  if (owner.kind !== "chat") throw new Error("A sidechat assistant requires a chat owner");
  const chatId = brandId<ChatId>(owner.chatId);
  if (useChatStore.getState().activeChatId !== chatId) {
    await switchChatAction(chatId);
    useChatStore.getState().setActiveChatId(chatId);
  }
  if (useSnapshotStore.getState().activeBranch?.id !== owner.branchId) {
    await activateBranchAction(chatId, brandId<ChatBranchId>(owner.branchId));
  }
  useNavigationStore.getState().setMode("play");
  useSidechatOpenStore.getState().setOpen(owner.chatId, true);
  useSidechatMobileStore.getState().setTab("sidechat");
}

/** Co-Author runs are chat-owned, not copilot threads. Reuse the existing chat
 * switch path so the character selection and canonical shell follow its chat. */
export async function openCoauthorChat(id: string): Promise<void> {
  const chatId = brandId<ChatId>(id);
  await switchChatAction(chatId);
  const chat = useSnapshotStore.getState().activeChat;
  if (chat?.id !== chatId || chat.mode !== "coauthor") throw new Error("Co-Author chat no longer exists");
  useChatStore.getState().setActiveChatId(chatId);
  useNavigationStore.getState().setMode("play");
  await coauthorReviews.hydrate(chatId);
}

/** Roleplay completion uses ordinary chat navigation, never an agent host. */
export async function openRoleplayChat(id: string): Promise<void> {
  const chatId = brandId<ChatId>(id);
  await switchChatAction(chatId);
  const chat = useSnapshotStore.getState().activeChat;
  if (chat?.id !== chatId || chat.mode !== "rp") throw new Error("Roleplay chat no longer exists");
  useChatStore.getState().setActiveChatId(chatId);
  useNavigationStore.getState().setMode("play");
}
