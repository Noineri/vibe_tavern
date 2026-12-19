import { createHash } from "node:crypto";
import type { StoreContainer } from "@vibe-tavern/db";
import { selectIncludedChatSummaries } from "../prompt/chat-summary-selection.js";

type AuthorityStores = Pick<StoreContainer, "chats" | "characters" | "presets" | "personas" | "lorebooks" | "chatSummaries" | "scripts">;

/** Snapshot the prompt inputs the chat's own assembly reads — and nothing else (owner
 * ruling 2026-12-18). The character, the selected persona, the lorebooks active for the
 * chat, the presets the assembly uses for this chat (its own, or the default when it has
 * none — plus the default preset's fallback system prompt and author's note, the only
 * fields the assembly reads from the default under another selection), the summaries the
 * assembly reads (the enabled branch summaries; the chat record's own summary when none
 * is enabled — the assembly's memory fallback), and the prompt scripts the assembly
 * executes for this chat. An edit to any other preset or persona — one this chat's
 * assembly never reads — moves nothing here. The manual binding and the automatic lanes
 * both read this one function, so both share one notion of "the prompt inputs changed". */
export async function snapshotOpenRouterWarmAuthority(stores: AuthorityStores, chatId: string): Promise<string | null> {
  const chat = await stores.chats.getById(chatId);
  if (!chat) return null;
  const [character, personas, presets] = await Promise.all([
    stores.characters.getById(chat.characterId), stores.personas.listAll(), stores.presets.listAll(),
  ]);
  if (!character) return null;
  const personaId = chat.personaId ?? personas.find((persona) => persona.defaultForNewChats)?.id ?? personas[0]?.id ?? "";
  const defaultPreset = presets.find((preset) => preset.isDefault);
  const presetId = chat.promptPresetId ?? defaultPreset?.id;
  const preset = presetId ? await stores.presets.getById(presetId) : null;
  const lorebooks = await stores.lorebooks.listAllActiveForChat(chat.characterId, personaId || null, chatId);
  // The summary memory exactly as the assembly builds it: the enabled branch summaries'
  // fields it reads — content, injection identity and the exclusion range that shapes the
  // history window — or, when none is enabled, the chat record's own summary (assembly's
  // memory fallback). The selection rule is the assembly's own (one derivation).
  const enabledSummaries = selectIncludedChatSummaries(await stores.chatSummaries.listByChatBranch(chatId, chat.activeBranchId));
  const summaries = enabledSummaries.length > 0
    ? enabledSummaries.map(({ id, source, content, excludeSummarized, summarizedFrom, summarizedTo }) =>
      ({ id, source, content, excludeSummarized, summarizedFrom, summarizedTo }))
    : chat.summary.trim() ? [chat.summary] : [];
  // The scripts the assembly executes: the same enabled-prompt selection the resolver runs
  // (global + entity/chat bindings; dice and interactive kinds never enter prompt assembly),
  // reduced to what the sandbox is handed — id, name, code and execution order.
  const scripts = (await stores.scripts.listAllEnabledForChat(chat.characterId, chat.personaId, chatId))
    .filter((script) => script.scriptKind !== "dice" && script.scriptKind !== "interactive")
    .map(({ id, name, code, sortOrder }) => ({ id, name, code, sortOrder }));
  // A turn may override the chat preset, and the default preset supplies fallback layers even
  // for another selection — but only its system prompt and author's note are read there.
  const presetFallback = defaultPreset && defaultPreset.id !== preset?.id
    ? { systemPrompt: defaultPreset.systemPrompt, authorsNote: defaultPreset.authorsNote } : null;
  return createHash("sha256").update(JSON.stringify({ character, persona: personas.find((item) => item.id === personaId), presetId, preset, presetFallback, lorebooks, summaries, scripts })).digest("hex");
}
