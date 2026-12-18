import { createHash } from "node:crypto";
import type { StoreContainer } from "@vibe-tavern/db";

type AuthorityStores = Pick<StoreContainer, "chats" | "characters" | "presets" | "personas" | "lorebooks">;

/** Snapshot the same effective character, preset and bound lore sources used by prompt assembly. */
export async function snapshotOpenRouterWarmAuthority(stores: AuthorityStores, chatId: string): Promise<string | null> {
  const chat = await stores.chats.getById(chatId);
  if (!chat) return null;
  const [character, personas, presets] = await Promise.all([
    stores.characters.getById(chat.characterId), stores.personas.listAll(), stores.presets.listAll(),
  ]);
  if (!character) return null;
  const personaId = chat.personaId ?? personas.find((persona) => persona.defaultForNewChats)?.id ?? personas[0]?.id ?? "";
  const presetId = chat.promptPresetId ?? presets.find((preset) => preset.isDefault)?.id;
  const preset = presetId ? await stores.presets.getById(presetId) : null;
  const lorebooks = await stores.lorebooks.listAllActiveForChat(chat.characterId, personaId || null, chatId);
  // A turn may override the chat preset, and the default preset supplies fallback layers even for another selection.
  return createHash("sha256").update(JSON.stringify({ character, persona: personas.find((item) => item.id === personaId), presetId, preset, presets, lorebooks })).digest("hex");
}
