import { beforeEach, describe, expect, test } from "bun:test";
import { brandId, IMAGE_DESCRIPTION_MODE } from "@vibe-tavern/domain";
import { wireBranch, wireChat, wireUiSettings, wireCharacter, wireImageDescriptionSelection } from "../../../test/wire-fixtures.js";
import type { ChatBranchId, ChatId, CharacterId, PersonaId } from "@vibe-tavern/domain";
import type { AppSnapshot } from "../../api/types.js";
import { useChatStore } from "../chat-store.js";
import { useSnapshotStore } from "../snapshot-store.js";
import { syncBootstrapSnapshotForActiveChat, patchAgentKindSettingsAction, patchUiSettingsAction, useBootstrapStore } from "./bootstrap-actions.js";
import { useNavigationStore } from "../navigation-store.js";

const chatId = (id: string) => id as ChatId;
const characterId = (id: string) => id as CharacterId;

function snapshot(id: string, personaName = "Persona"): AppSnapshot {
  const typedId = chatId(id);
  return {
    chats: [
      {
        id: typedId,
        title: `Chat ${id}`,
        characterId: characterId("char-1"),
        characterName: "Character",
        subtitle: "",
        activeBranchLabel: "main",
        mode: "rp",
        messageCount: 0,
        lastMessageAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    allCharacters: [],
    activeChat: wireChat({
      id: typedId,
      title: `Chat ${id}`,
      characterId: characterId("char-1"),
      personaId: brandId<PersonaId>("persona-1"),
      promptPresetId: null,
      activeBranchId: brandId<ChatBranchId>("branch-1"),
    }),
    // `ChatBranch` has no `rootMessageId`/`updatedAt` — those two erased-cast
    // members were dead on the wire shape and nothing reads them here.
    activeBranch: wireBranch({ id: brandId<ChatBranchId>("branch-1"), chatId: typedId, label: "main" }),
    branches: [],
    messages: [],
    summaries: [],
    promptTrace: null,
    character: {
      ...wireCharacter(),
      id: "char-1",
      name: "Character",
      avatarExt: null,
      avatarFullExt: null,
      description: "",
      scenario: "",
      systemPrompt: "",
      subtitle: "",
      firstMessage: null,
      mesExample: null,
      mesExampleMode: "always",
      mesExampleDepth: 4,
      alternateGreetings: [],
      postHistoryInstructions: null,
      creatorNotes: null,
      depthPrompt: null,
      depthPromptDepth: null,
      depthPromptRole: null,
      tags: [],
      avatarAssetId: null,
      avatarFullAssetId: null,
      personalitySummary: null,
      avatarCropJson: null,
      includeGalleryInPrompt: false,
      includeAvatarInPrompt: false,
      avatarDescription: null,
      updatedAt: "2024-01-01T00:00:00.000Z",
    },
    persona: {
      id: "persona-1",
      name: personaName,
      avatarExt: null,
      avatarFullExt: null,
      description: "",
      pronouns: null,
      pronounForms: null,
      avatarAssetId: null,
      avatarFullAssetId: null,
      avatarCropJson: null,
      defaultForNewChats: false,
      includeAvatarInPrompt: false,
      avatarDescription: null,
      updatedAt: "2024-01-01T00:00:00.000Z",
    },
  };
}

beforeEach(() => {
  useSnapshotStore.getState().clear();
  useChatStore.getState().setActiveChatId(null);
  useNavigationStore.getState().setMode("play");
  useBootstrapStore.setState({ data: null });
});

describe("syncBootstrapSnapshotForActiveChat", () => {
  test("does not overwrite an active chat with bootstrap's initial chat", async () => {
    useChatStore.getState().setActiveChatId(chatId("active-chat"));
    useSnapshotStore.getState().ingestSnapshot(snapshot("active-chat", "Old persona"));

    const fetched: string[] = [];
    await syncBootstrapSnapshotForActiveChat(
      {
        initialChatId: chatId("initial-chat"),
        snapshot: snapshot("initial-chat", "Wrong persona"),
      },
      async (id) => {
        fetched.push(id);
        return snapshot(id, "Refreshed active persona");
      },
    );

    const state = useSnapshotStore.getState();
    expect(fetched).toEqual(["active-chat"]);
    expect(useChatStore.getState().activeChatId).toBe(chatId("active-chat"));
    expect(state.activeChat?.id).toBe(chatId("active-chat"));
    expect(state.persona?.name).toBe("Refreshed active persona");
  });

  test("keeps the existing active snapshot if active refresh returns a different chat", async () => {
    useChatStore.getState().setActiveChatId(chatId("active-chat"));
    useSnapshotStore.getState().ingestSnapshot(snapshot("active-chat", "Existing persona"));

    await syncBootstrapSnapshotForActiveChat(
      {
        initialChatId: chatId("initial-chat"),
        snapshot: snapshot("initial-chat", "Wrong persona"),
      },
      async () => snapshot("other-chat", "Other persona"),
    );

    const state = useSnapshotStore.getState();
    expect(state.activeChat?.id).toBe(chatId("active-chat"));
    expect(state.persona?.name).toBe("Existing persona");
  });

  test("keeps the existing active snapshot if active refresh fails", async () => {
    useChatStore.getState().setActiveChatId(chatId("active-chat"));
    useSnapshotStore.getState().ingestSnapshot(snapshot("active-chat", "Existing persona"));

    await syncBootstrapSnapshotForActiveChat(
      {
        initialChatId: chatId("initial-chat"),
        snapshot: snapshot("initial-chat", "Wrong persona"),
      },
      async () => {
        throw new Error("network failed");
      },
    );

    const state = useSnapshotStore.getState();
    expect(state.activeChat?.id).toBe(chatId("active-chat"));
    expect(state.persona?.name).toBe("Existing persona");
  });

  test("ingests bootstrap snapshot when no chat is active yet", async () => {
    await syncBootstrapSnapshotForActiveChat({
      initialChatId: chatId("initial-chat"),
      snapshot: snapshot("initial-chat", "Bootstrap persona"),
    });

    const state = useSnapshotStore.getState();
    expect(state.activeChat?.id).toBe(chatId("initial-chat"));
    expect(state.persona?.name).toBe("Bootstrap persona");
  });
});

describe("patchUiSettingsAction", () => {
  const baseSettings = {
    ...wireUiSettings(),
    id: "default",
    theme: "dark",
    chatFontSize: 15,
    uiFontSize: 14,
    messageWidth: 700,
    language: "en",
    activePromptPresetId: null,
    aiAssistantProviderId: null,
    aiAssistantModelName: null,
    coauthorProviderId: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  test("a late unrelated settings response preserves a newer editor pair", async () => {
    const previous = useBootstrapStore.getState().data;
    const initial = { ...baseSettings, messageEditorProviderId: "old-profile", messageEditorModelName: "old-model" };
    useBootstrapStore.setState({ data: {
      initialChatId: null, snapshot: null, isFirstRun: false, allCharacters: [], promptPresets: [],
      uiSettings: initial, agentKindSettings: {}, isArmServer: false,
    } });
    const stale = Promise.withResolvers<typeof initial>();
    try {
      const unrelatedSave = patchUiSettingsAction({ theme: "light" }, async () => stale.promise);
      await patchUiSettingsAction({ messageEditorProviderId: "new-profile", messageEditorModelName: "new-model" }, async () => ({
        ...initial, messageEditorProviderId: "new-profile", messageEditorModelName: "new-model",
      }));
      stale.resolve({ ...initial, theme: "light" });
      await unrelatedSave;
      expect(useBootstrapStore.getState().data?.uiSettings).toMatchObject({
        theme: "light", messageEditorProviderId: "new-profile", messageEditorModelName: "new-model",
      });
    } finally {
      useBootstrapStore.setState({ data: previous });
    }
  });

  test("merges a coauthor binding patch into the live bootstrap store", async () => {
    useBootstrapStore.setState({
      data: {
        initialChatId: null,
        snapshot: null,
        isFirstRun: false,
        allCharacters: [],
        promptPresets: [],
        uiSettings: { ...baseSettings },
        agentKindSettings: {},
        isArmServer: false,
      },
    });

    const result = await patchUiSettingsAction(
      { coauthorProviderId: "prov_1" },
      async (input) => ({ ...baseSettings, ...input, updatedAt: "2026-02-02" }),
    );

    expect(result.coauthorProviderId).toBe("prov_1");
    const live = useBootstrapStore.getState().data!.uiSettings;
    expect(live.coauthorProviderId).toBe("prov_1");
    expect(live.updatedAt).toBe("2026-02-02");
  });

  test("explicit null clears a coauthor field in the live store", async () => {
    useBootstrapStore.setState({
      data: {
        initialChatId: null,
        snapshot: null,
        isFirstRun: false,
        allCharacters: [],
        promptPresets: [],
        uiSettings: { ...baseSettings, coauthorProviderId: "prov_1" },
        agentKindSettings: {},
        isArmServer: false,
      },
    });

    await patchUiSettingsAction(
      { coauthorProviderId: null },
      async (input) => ({ ...baseSettings, ...input }),
    );

    const live = useBootstrapStore.getState().data!.uiSettings;
    expect(live.coauthorProviderId).toBeNull();
  });

  test("preserves snapshot and other bootstrap payload fields", async () => {
    const snap = snapshot("initial-chat", "Preserved");
    useBootstrapStore.setState({
      data: {
        initialChatId: chatId("initial-chat"),
        snapshot: snap,
        isFirstRun: false,
        allCharacters: [{ id: "char-1", name: "Char", subtitle: "", tags: [], avatarAssetId: null, avatarFullAssetId: null, avatarCropJson: null, avatarExt: null, avatarFullExt: null, updatedAt: "" }],
        promptPresets: [],
        uiSettings: { ...baseSettings },
        agentKindSettings: {},
        isArmServer: false,
      },
    });

    await patchUiSettingsAction(
      { coauthorProviderId: "prov_2" },
      async (input) => ({ ...baseSettings, ...input }),
    );

    const data = useBootstrapStore.getState().data!;
    // Snapshot and character list survive the settings patch.
    expect(data.snapshot).toBe(snap);
    expect(data.allCharacters).toHaveLength(1);
    expect(data.uiSettings.coauthorProviderId).toBe("prov_2");
  });

  test("updates live oracle settings from the server response without replacing the snapshot", async () => {
    const snap = snapshot("initial-chat");
    const previous = useBootstrapStore.getState().data;
    useBootstrapStore.setState({ data: {
      initialChatId: chatId("initial-chat"), snapshot: snap, isFirstRun: false, allCharacters: [],
      promptPresets: [], uiSettings: { ...baseSettings, language: "ru" }, agentKindSettings: {}, isArmServer: false,
    } });
    try {
      const sent = { modelCatalogAutoRefresh: true, reasoningEffortFallbackDirection: "lower" } satisfies Parameters<typeof patchUiSettingsAction>[0];
      const update = { ...baseSettings, ...sent, language: "ru", modelCatalogUseProxy: true };
      const result = await patchUiSettingsAction(sent, async (input) => {
        expect(input).toEqual(sent);
        return update;
      });
      const data = useBootstrapStore.getState().data;
      expect(result).toBe(update);
      expect(data?.uiSettings).toBe(update);
      expect(data?.snapshot).toBe(snap);
      expect(data?.initialChatId).toBe(chatId("initial-chat"));
    } finally {
      useBootstrapStore.setState({ data: previous });
    }
  });
});

describe("patchUiSettingsAction — image description setting wire (NI-23)", () => {
  function seedBootstrap(): void {
    useBootstrapStore.setState({
      data: {
        initialChatId: chatId("initial-chat"),
        snapshot: snapshot("initial-chat", "Preserved"),
        isFirstRun: false,
        allCharacters: [{ id: "char-1", name: "Char", subtitle: "", tags: [], avatarAssetId: null, avatarFullAssetId: null, avatarCropJson: null, avatarExt: null, avatarFullExt: null, updatedAt: "" }],
        promptPresets: [],
        uiSettings: { ...wireUiSettings() },
        agentKindSettings: {},
        isArmServer: false,
      },
    });
  }

  test("carries an atomic adopted record into the live uiSettings without resetting the rest of the bootstrap state", async () => {
    seedBootstrap();
    const snap = useBootstrapStore.getState().data!.snapshot;
    const adopted = wireImageDescriptionSelection();
    const updated = { ...wireUiSettings(), imageDescriptionSetting: adopted, updatedAt: "2026-02-02T00:00:00.000Z" };
    const result = await patchUiSettingsAction(
      { imageDescriptionSetting: adopted },
      async (input) => {
        expect(input).toEqual({ imageDescriptionSetting: adopted });
        return updated;
      },
    );

    expect(result).toBe(updated);
    const data = useBootstrapStore.getState().data!;
    expect(data.uiSettings.imageDescriptionSetting).toEqual(adopted);
    // The rest of the bootstrap state survives the save untouched.
    expect(data.snapshot).toBe(snap);
    expect(data.allCharacters).toHaveLength(1);
    expect(data.initialChatId).toBe(chatId("initial-chat"));
    expect(data.agentKindSettings).toEqual({});
    expect(data.isArmServer).toBe(false);
  });

  test("an explicit cleared target reaches the server and the returned record replaces the live value", async () => {
    seedBootstrap();
    const cleared = wireImageDescriptionSelection({ target: null });
    const returned = { ...wireUiSettings(), imageDescriptionSetting: cleared };
    await patchUiSettingsAction({ imageDescriptionSetting: cleared }, async (input) => {
      expect(input).toEqual({ imageDescriptionSetting: cleared });
      return returned;
    });

    const live = useBootstrapStore.getState().data!.uiSettings.imageDescriptionSetting;
    // The explicit clear stays a record — distinct from the null sentinel.
    expect(live).toEqual({ mode: "when_needed", target: null });
    expect(live).not.toBeNull();
  });

  test("a rejected save leaves the entire bootstrap store untouched and rethrows", async () => {
    seedBootstrap();
    const dataBefore = useBootstrapStore.getState().data;
    let thrown: unknown;
    try {
      await patchUiSettingsAction({ imageDescriptionSetting: wireImageDescriptionSelection() }, async () => {
        throw new Error("RpcError: invalid imageDescriptionSetting target (422)");
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    // Reference identity: the save mutated no state at all.
    expect(useBootstrapStore.getState().data).toBe(dataBefore);
  });

  test("the store shows the server's returned record, not a client-side field merge", async () => {
    seedBootstrap();
    // The server echoes a DIFFERENT normalized value than the client sent —
    // the whole-record replace must land it, never a client-side merge.
    const serverNormalized = { ...wireUiSettings(), imageDescriptionSetting: wireImageDescriptionSelection({ mode: IMAGE_DESCRIPTION_MODE.always, target: null }) };
    await patchUiSettingsAction({ imageDescriptionSetting: wireImageDescriptionSelection() }, async () => serverNormalized);

    expect(useBootstrapStore.getState().data!.uiSettings).toBe(serverNormalized);
    expect(useBootstrapStore.getState().data!.uiSettings.imageDescriptionSetting).toEqual({ mode: "always", target: null });
  });
});

describe("patchAgentKindSettingsAction (SC-0e)", () => {
  function seedKindMap(): void {
    useBootstrapStore.setState({
      data: {
        initialChatId: null,
        snapshot: null,
        isFirstRun: false,
        allCharacters: [],
        promptPresets: [],
        uiSettings: { ...wireUiSettings() },
        agentKindSettings: {
          script: {
            agentKind: "script",
            providerProfileId: "p2",
            modelName: "m2",
            defaultProfileId: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
            servesChatModes: [],
            autoCompactDefault: true,
          },
        },
        isArmServer: false,
      },
    });
  }

  test("merges the returned row into the kind entry and leaves siblings untouched", async () => {
    seedKindMap();
    const updated = {
      agentKind: "experience",
      providerProfileId: "p1",
      modelName: "m1",
      defaultProfileId: null,
      updatedAt: "2026-02-02T00:00:00.000Z",
      servesChatModes: [],
      autoCompactDefault: true,
    };
    const result = await patchAgentKindSettingsAction("experience", { providerProfileId: "p1", modelName: "m1" }, async () => updated);
    expect(result).toBe(updated);
    const map = useBootstrapStore.getState().data!.agentKindSettings;
    expect(map["experience"]).toBe(updated);
    // The sibling kind keeps its own row (per-assistant independence).
    expect(map["script"]).toMatchObject({ providerProfileId: "p2", modelName: "m2" });
  });

  test("returns the row without crashing when the store has no data", async () => {
    const updated = {
      agentKind: "experience",
      providerProfileId: "p1",
      modelName: "m1",
      defaultProfileId: null,
      updatedAt: "2026-02-02T00:00:00.000Z",
      servesChatModes: [],
      autoCompactDefault: true,
    };
    const result = await patchAgentKindSettingsAction("experience", { providerProfileId: "p1" }, async () => updated);
    expect(result).toBe(updated);
  });
});
