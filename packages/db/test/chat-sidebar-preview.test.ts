import { describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { createDb } from '../src/db-connection.js';
import { ChatStore } from '../src/stores/chat-store.js';
import { characters, chats, chatBranches, messages, messageVariants } from '../src/db-schema.js';

const timestamp = '2025-01-01T00:00:00.000Z';

describe('sidebar preview candidates', () => {
  test('reads only the latest eligible message on the resolved owned branch', async () => {
    const db = await createDb(':memory:');
    const store = new ChatStore(db);
    db.insert(characters).values([
      { id: 'one', name: 'One', createdAt: timestamp, updatedAt: timestamp },
      { id: 'two', name: 'Two', createdAt: timestamp, updatedAt: timestamp },
    ]).run();
    db.insert(chats).values([
      { id: 'first', characterId: 'one', activeBranchId: 'fork', title: 'First', createdAt: timestamp, updatedAt: timestamp },
      { id: 'second', characterId: 'two', activeBranchId: 'fork', title: 'Second', createdAt: timestamp, updatedAt: timestamp },
      { id: 'coauthor', characterId: 'one', activeBranchId: 'co-root', mode: 'coauthor', title: 'Coauthor', createdAt: timestamp, updatedAt: timestamp },
    ]).run();
    db.insert(chatBranches).values([
      { id: 'root', chatId: 'first', label: 'Root', createdAt: timestamp },
      { id: 'fork', chatId: 'first', parentBranchId: 'root', label: 'Fork', createdAt: timestamp },
      { id: 'second-root', chatId: 'second', label: 'Root', createdAt: timestamp },
      { id: 'co-root', chatId: 'coauthor', label: 'Root', createdAt: timestamp },
    ]).run();
    const rows = [
      { id: 'root-msg', chatId: 'first', branchId: 'root', position: 0, role: 'user', state: 'complete', content: 'root' },
      { id: 'chosen', chatId: 'first', branchId: 'fork', position: 0, role: 'assistant', state: 'edited', content: 'base' },
      { id: 'pending', chatId: 'first', branchId: 'fork', position: 1, role: 'assistant', state: 'pending', content: 'pending' },
      { id: 'system', chatId: 'first', branchId: 'fork', position: 2, role: 'system', state: 'complete', content: 'system' },
      { id: 'tool', chatId: 'first', branchId: 'fork', position: 3, role: 'tool', state: 'complete', content: 'tool' },
      { id: 'deleted', chatId: 'first', branchId: 'fork', position: 4, role: 'user', state: 'deleted', content: 'deleted' },
      { id: 'fallback', chatId: 'second', branchId: 'second-root', position: 0, role: 'user', state: 'complete', content: 'fallback' },
    ];
    db.insert(messages).values(rows.map((row) => ({ ...row, authorType: row.role, createdAt: timestamp, updatedAt: timestamp }))).run();
    db.insert(messageVariants).values([
      { id: 'unselected', messageId: 'chosen', variantIndex: 0, content: 'wrong', isSelected: 0, createdAt: timestamp },
      { id: 'selected', messageId: 'chosen', variantIndex: 1, content: 'selected text', isSelected: 1, createdAt: timestamp },
    ]).run();
    const before = await store.getChatListSummaries();
    expect(await store.getSidebarPreviewCandidates(['first', 'second', 'coauthor', 'missing'])).toEqual([
      { chatId: 'first', characterId: 'one', promptPresetId: null, role: 'assistant', branchId: 'fork', messageId: 'chosen', text: 'selected text' },
      { chatId: 'second', characterId: 'two', promptPresetId: null, role: 'user', branchId: 'second-root', messageId: 'fallback', text: 'fallback' },
    ]);
    expect(await store.getSidebarPreviewCandidates(['first', 'second'], 'one')).toEqual([
      { chatId: 'first', characterId: 'one', promptPresetId: null, role: 'assistant', branchId: 'fork', messageId: 'chosen', text: 'selected text' },
    ]);
    expect(await store.getSidebarPreviewCandidates([])).toEqual([]);
    expect(await store.getChatListSummaries()).toEqual(before);
    expect((await store.getById('second'))?.activeBranchId).toBe('fork');
  });

  test('bounds a long branch without substituting an older candidate', async () => {
    const db = await createDb(':memory:');
    const store = new ChatStore(db);
    db.insert(characters).values({ id: 'owner', name: 'Owner', createdAt: timestamp, updatedAt: timestamp }).run();
    db.insert(chats).values([
      { id: 'long', characterId: 'owner', activeBranchId: 'long-root', title: 'Long', createdAt: timestamp, updatedAt: timestamp },
      { id: 'empty', characterId: 'owner', activeBranchId: 'empty-root', title: 'Empty', createdAt: timestamp, updatedAt: timestamp },
    ]).run();
    db.insert(chatBranches).values([
      { id: 'long-root', chatId: 'long', label: 'Root', createdAt: timestamp },
      { id: 'empty-root', chatId: 'empty', label: 'Root', createdAt: timestamp },
    ]).run();
    db.insert(messages).values(Array.from({ length: 500 }, (_, position) => ({
      id: `message-${position}`, chatId: 'long', branchId: 'long-root', position,
      role: 'user', authorType: 'user', state: 'complete',
      content: position === 499 ? '😀'.repeat(4097) : `text-${position}`,
      createdAt: timestamp, updatedAt: timestamp,
    }))).run();
    expect(await store.getSidebarPreviewCandidates(['long', 'empty'])).toEqual([]);
    db.update(messages).set({ content: '😀'.repeat(4096) })
      .where(eq(messages.id, 'message-499')).run();
    const candidates = await store.getSidebarPreviewCandidates(['long', 'empty']);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.messageId).toBe('message-499');
    expect(candidates[0]?.text).toBe('😀'.repeat(4096));
    await expect(store.getSidebarPreviewCandidates(['long', 'long'])).rejects.toThrow();
    await expect(store.getSidebarPreviewCandidates(Array.from({ length: 65 }, (_, index) => String(index)))).rejects.toThrow();
  });
});
