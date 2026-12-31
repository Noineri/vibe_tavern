import { expect, it, mock } from "bun:test";
import { brandId, type ChatId, type CharacterId } from "@vibe-tavern/domain";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";

useDomEnv({ failOnNetwork: true });
const { fireEvent, render } = await import("@testing-library/react");
installI18nContextSeam({ custom: { t: (key, options) => key === "chat_count" ? `chats:${options?.count}` : key } });
const { CharacterLibraryPanel } = await import("./character-library-panel.js");

const characters = [
  { id: "one", name: "A very long character name", subtitle: "A real tagline", tags: ["magic", "night"], avatarAssetId: null, avatarCropJson: null, avatarExt: null, updatedAt: "2026-01-01" },
  { id: "two", name: "Second", subtitle: "Another tagline", tags: ["magic"], avatarAssetId: null, avatarCropJson: null, avatarExt: null, updatedAt: "2026-01-02" },
];

it("filters independent library cards by name and all selected tags and focuses the requested card", () => {
  const onSelect = mock(() => {});
  const view = render(<CharacterLibraryPanel characters={characters} chats={[]} initialCharacterId="one" onSelect={onSelect} />);
  const first = view.getByRole("button", { name: "A very long character name" });
  expect(document.activeElement).toBe(first);
  expect(view.getByText("A real tagline")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "magic" }));
  fireEvent.click(view.getByRole("button", { name: "night" }));
  expect(view.queryByRole("button", { name: "Second" })).toBeNull();
  fireEvent.change(view.getByPlaceholderText("search_name_placeholder"), { target: { value: "missing" } });
  expect(view.getByText("search_no_results")).toBeTruthy();
  expect(onSelect).not.toHaveBeenCalled();
});

it("updates cards from supplied metadata and distinguishes an empty library", () => {
  const onSelect = mock(() => {});
  const view = render(<CharacterLibraryPanel characters={characters} chats={[]} onSelect={onSelect} />);
  expect(view.getAllByText("chats:0").length).toBe(2);
  view.rerender(<CharacterLibraryPanel characters={[{ ...characters[0]!, subtitle: "Updated tagline" }]} chats={[]} onSelect={onSelect} />);
  expect(view.getByText("Updated tagline")).toBeTruthy();
  expect(view.queryByText("A real tagline")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "A very long character name" }));
  expect(onSelect).toHaveBeenCalledTimes(1);
  view.rerender(<CharacterLibraryPanel characters={[]} chats={[]} onSelect={onSelect} />);
  expect(view.getByText("sidebar_no_characters")).toBeTruthy();
});

it("uses the current RP chat summaries and ignores Co-Author chats", () => {
  const chats = [
    { id: brandId<ChatId>("rp"), characterId: brandId<CharacterId>("one"), title: "RP", characterName: "", subtitle: "", activeBranchLabel: "", mode: "rp" as const, messageCount: 0, lastMessageAt: "2026-01-01", updatedAt: "2026-01-01" },
    { id: brandId<ChatId>("co"), characterId: brandId<CharacterId>("one"), title: "Draft", characterName: "", subtitle: "", activeBranchLabel: "", mode: "coauthor" as const, messageCount: 0, lastMessageAt: "2026-01-02", updatedAt: "2026-01-02" },
  ];
  const view = render(<CharacterLibraryPanel characters={characters} chats={chats} onSelect={() => {}} />);
  expect(view.getByText("chats:1")).toBeTruthy();
  view.rerender(<CharacterLibraryPanel characters={characters} chats={[]} onSelect={() => {}} />);
  expect(view.queryByText("chats:1")).toBeNull();
});

it.each([false, true])("renders the same library in the desktop and touch hosts (touch=%s)", async (touch) => {
  const { CharacterLibraryDialog } = await import("../modals/character-library-dialog.js");
  const view = render(<CharacterLibraryDialog open touch={touch} initialCharacterId="one" onClose={() => {}} characters={characters} chats={[]} onSelect={() => {}} />);
  expect(await view.findByRole("button", { name: "A very long character name" })).toBeTruthy();
  expect(view.getByRole("group", { name: "filter_by_tags" })).toBeTruthy();
  expect(document.activeElement).toBe(view.getByRole("button", { name: "A very long character name" }));
  view.unmount();
});
