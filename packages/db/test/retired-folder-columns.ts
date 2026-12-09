// Test support: the seven tables that carried the retired folder-tracking
// columns, with the thirteen columns SU-7's drop migration (0150) removed —
// one data source for every test that seeds or proves that drop.
//
// Readers: storage-unification-drop.test.ts (pre-drop seeding, kept-column
// pairing, and the post-drop absence proof) and
// migration-order-after-owner-branch.test.ts (the absence half of the drop
// proof, on an owner-branch watermark the real drop never ran under).

/** The seven tables that carried the retired folder-tracking columns. */
export const RETIRED_FOLDER_COLUMNS: Record<string, string[]> = {
  characters: ["content_hash", "has_file_on_disk"],
  personas: ["content_hash", "has_file_on_disk"],
  lorebooks: ["content_hash", "has_file_on_disk"],
  lore_entries: ["content_hash", "has_file_on_disk"],
  scripts: ["content_hash", "has_file_on_disk"],
  prompt_presets: ["content_hash", "has_file_on_disk"],
  chat_summaries: ["content_hash"],
};
