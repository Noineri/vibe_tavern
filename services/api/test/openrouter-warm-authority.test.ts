import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, characters, chats, chatBranches } from "@vibe-tavern/db";
import { snapshotOpenRouterWarmAuthority } from "../src/domain/chat/openrouter-warm-authority.js";

// The warm authority must hash exactly the prompt inputs the chat's own assembly
// reads (owner ruling 2026-12-18) — the selected persona, the chat's own preset
// plus the default preset's fallback layers, the active lorebooks, the enabled
// summaries and the executed prompt scripts — and no other record: an unrelated
// preset or persona edit must leave the hash (and with it the manual action)
// alone. Store-backed per input; no provider, no transport.

const chatId = "chat";
const branchId = "branch";
const otherBranchId = "branch-other";
const timestamp = new Date(Date.parse("2026-12-18T00:00:00Z")).toISOString();

type Fixture = Awaited<ReturnType<typeof setup>>;

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "vt-warm-authority-"));
  const stores = await createStoreContainer(":memory:", root);
  await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  stores.db.insert(characters).values({ id: "character", name: "Authority", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chats).values({ id: chatId, characterId: "character", activeBranchId: branchId, title: "Authority", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chatBranches).values({ id: branchId, chatId, label: "Branch", createdAt: timestamp }).run();
  stores.db.insert(chatBranches).values({ id: otherBranchId, chatId, label: "Other branch", createdAt: timestamp }).run();
  return { stores, hash: () => snapshotOpenRouterWarmAuthority(stores, chatId) };
}

/** An enabled summary on the chat's active branch — the kind assembly reads. */
function enabledSummary(stores: Fixture["stores"]) {
  return stores.chatSummaries.create({ chatId, branchId, content: "Summary of earlier turns", summarizedFrom: 0, summarizedTo: 0, includeInContext: true, excludeSummarized: true });
}

/** A lorebook bound to the fixture character with one enabled entry (the B2 probe's binding shape). */
async function characterLorebook(stores: Fixture["stores"]) {
  const book = await stores.lorebooks.createLorebook({ name: "Bound lore", scopeType: "entity" });
  await stores.lorebooks.addLink(book.id, "character", "character");
  return stores.lorebooks.createEntry(book.id, { title: "Lore", content: "bound lore content", keys: ["Question"] });
}

async function defaultPreset(stores: Fixture["stores"]) {
  const preset = (await stores.presets.listAll()).find((item) => item.isDefault);
  if (!preset) throw new Error("Missing default preset");
  return preset;
}

interface Leg { name: string; arrange?: (h: Fixture) => Promise<void>; act: (h: Fixture) => Promise<void> }

const moves: Leg[] = [
  { name: "the character", act: async (h) => { await h.stores.characters.update("character", { description: "Changed character" }); } },
  { name: "the selected (default) persona", act: async (h) => {
      const persona = (await h.stores.personas.listAll()).find((item) => item.defaultForNewChats);
      if (!persona) throw new Error("Missing default persona");
      await h.stores.personas.update(persona.id, { description: "Changed persona" });
    } },
  { name: "the chat's own bound persona", arrange: async (h) => {
      const bound = await h.stores.personas.create({ name: "Bound persona" });
      await h.stores.chats.setPersona(chatId, bound.id);
    }, act: async (h) => {
      const bound = await h.stores.chats.getById(chatId).then((chat) => chat?.personaId);
      if (!bound) throw new Error("Missing bound persona");
      await h.stores.personas.update(bound, { description: "Changed bound persona" });
    } },
  { name: "an active lorebook entry", arrange: async (h) => { await characterLorebook(h.stores); },
    act: async (h) => {
      const entries = await h.stores.lorebooks.listAllActiveForChat("character", null, chatId);
      const entry = entries.flatMap((set) => set.entries).find((item) => item.title === "Lore");
      if (!entry) throw new Error("Missing active lore entry");
      await h.stores.lorebooks.updateEntry(entry.id, { content: "CHANGED lore content" });
    } },
  { name: "the chat's own preset", arrange: async (h) => {
      const own = await h.stores.presets.create({ name: "Chat preset" });
      await h.stores.chats.setPromptPreset(chatId, own.id);
    }, act: async (h) => {
      const presetId = await h.stores.chats.getById(chatId).then((chat) => chat?.promptPresetId);
      if (!presetId) throw new Error("Missing chat preset");
      await h.stores.presets.update(presetId, { systemPrompt: "Changed chat preset" });
    } },
  { name: "the default preset while it is the selection", act: async (h) => {
      const preset = await defaultPreset(h.stores);
      await h.stores.presets.update(preset.id, { systemPrompt: "Changed default preset" });
    } },
  { name: "the default preset's fallback system prompt under another selection", arrange: async (h) => {
      const own = await h.stores.presets.create({ name: "Chat preset" });
      await h.stores.chats.setPromptPreset(chatId, own.id);
    }, act: async (h) => {
      const preset = await defaultPreset(h.stores);
      await h.stores.presets.update(preset.id, { systemPrompt: "Changed fallback layer" });
    } },
  { name: "the default preset's fallback author's note under another selection", arrange: async (h) => {
      const own = await h.stores.presets.create({ name: "Chat preset" });
      await h.stores.chats.setPromptPreset(chatId, own.id);
    }, act: async (h) => {
      const preset = await defaultPreset(h.stores);
      await h.stores.presets.update(preset.id, { authorsNote: "Changed fallback note" });
    } },
  { name: "an enabled summary created", act: async (h) => { await enabledSummary(h.stores); } },
  { name: "an enabled summary's content edited", arrange: async (h) => { await enabledSummary(h.stores); },
    act: async (h) => {
      const summaries = await h.stores.chatSummaries.listByChatBranch(chatId, branchId);
      if (!summaries[0]) throw new Error("Missing fixture summary");
      await h.stores.chatSummaries.update(summaries[0].id, { content: "CHANGED summary content" });
    } },
  { name: "a summary leaving the enabled set", arrange: async (h) => { await enabledSummary(h.stores); },
    act: async (h) => {
      const summaries = await h.stores.chatSummaries.listByChatBranch(chatId, branchId);
      if (!summaries[0]) throw new Error("Missing fixture summary");
      await h.stores.chatSummaries.update(summaries[0].id, { includeInContext: false });
    } },
  { name: "the chat record's own summary (the no-enabled-summaries fallback)", act: async (h) => {
      await h.stores.chats.updateSummary(chatId, "Legacy chat summary changed");
    } },
  { name: "an enabled prompt script created", act: async (h) => {
      await h.stores.scripts.create({ name: "injection", scriptKind: "prompt", scopeType: "global", enabled: true,
        code: "context.chat.injectMessage('script injection');" });
    } },
  { name: "an executed script's code edited", arrange: async (h) => {
      await h.stores.scripts.create({ name: "injection", scriptKind: "prompt", scopeType: "global", enabled: true,
        code: "context.chat.injectMessage('script injection');" });
    }, act: async (h) => {
      const script = (await h.stores.scripts.listAllEnabledForChat("character", null, chatId)).find((item) => item.name === "injection");
      if (!script) throw new Error("Missing fixture script");
      await h.stores.scripts.update(script.id, { code: "context.chat.injectMessage('CHANGED injection');" });
    } },
  { name: "a script leaving the executed set", arrange: async (h) => {
      await h.stores.scripts.create({ name: "injection", scriptKind: "prompt", scopeType: "global", enabled: true,
        code: "context.chat.injectMessage('script injection');" });
    }, act: async (h) => {
      const script = (await h.stores.scripts.listAllEnabledForChat("character", null, chatId)).find((item) => item.name === "injection");
      if (!script) throw new Error("Missing fixture script");
      await h.stores.scripts.update(script.id, { enabled: false });
    } },
];

const stays: Leg[] = [
  { name: "an unrelated preset created and edited", act: async (h) => {
      const unrelated = await h.stores.presets.create({ name: "Unrelated preset" });
      await h.stores.presets.update(unrelated.id, { systemPrompt: "Unrelated preset prompt" });
    } },
  { name: "an unrelated persona created and edited", act: async (h) => {
      const unrelated = await h.stores.personas.create({ name: "Unrelated persona" });
      await h.stores.personas.update(unrelated.id, { description: "Unrelated persona prompt" });
    } },
  { name: "a disabled summary created", act: async (h) => {
      await h.stores.chatSummaries.create({ chatId, branchId, content: "Disabled summary", summarizedFrom: 0, summarizedTo: 0, includeInContext: false, excludeSummarized: false });
    } },
  { name: "an enabled summary on another branch created", act: async (h) => {
      await h.stores.chatSummaries.create({ chatId, branchId: otherBranchId, content: "Other branch summary", summarizedFrom: 0, summarizedTo: 0, includeInContext: true, excludeSummarized: true });
    } },
  { name: "a dice-kind script created enabled", act: async (h) => {
      await h.stores.scripts.create({ name: "dice", scriptKind: "dice", scopeType: "global", enabled: true, code: "1;" });
    } },
  { name: "a disabled prompt script created", act: async (h) => {
      await h.stores.scripts.create({ name: "idle", scriptKind: "prompt", scopeType: "global", enabled: false,
        code: "context.chat.injectMessage('never runs');" });
    } },
  { name: "an earlier message edited (history is the binding's stamp, not the authority)", arrange: async (h) => {
      await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
      await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Answer" });
    }, act: async (h) => {
      const messages = await h.stores.messages.getMessages(branchId);
      const user = messages.find((message) => message.role === "user");
      if (!user) throw new Error("Missing fixture user message");
      await h.stores.messages.editMessage(user.id, "Edited question");
    } },
];

test.each(moves)("the hash moves when $name changes", async ({ arrange, act }) => {
  const h = await setup();
  await arrange?.(h);
  const before = await h.hash();
  expect(before).toBeTruthy();
  await act(h);
  expect(await h.hash()).not.toBe(before);
});

test.each(stays)("the hash stays when $name changes", async ({ arrange, act }) => {
  const h = await setup();
  await arrange?.(h);
  const before = await h.hash();
  expect(before).toBeTruthy();
  await act(h);
  expect(await h.hash()).toBe(before);
});
