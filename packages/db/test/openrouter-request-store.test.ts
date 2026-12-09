import { beforeAll, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { createDb, type AppDb } from '../src/db-connection.js';
import { characters, chats, chatBranches } from '../src/db-schema.js';
import { OpenRouterRequestStore } from '../src/stores/openrouter-request-store.js';

let db: AppDb;
let store: OpenRouterRequestStore;
const now = new Date();
const today = now.toISOString();
const yesterday = new Date(now.getTime() - 86400000).toISOString();

beforeAll(async () => {
  db = await createDb(':memory:', undefined, { realMigrations: true });
  store = new OpenRouterRequestStore(db);
  for (const id of ['direct', 'cascade', 'fork', 'import']) {
    db.insert(characters).values({ id, name: id, createdAt: today, updatedAt: today }).run();
    db.insert(chats).values({ id, characterId: id, activeBranchId: id, title: id, createdAt: today, updatedAt: today }).run();
    db.insert(chatBranches).values({ id, chatId: id, label: id, createdAt: today }).run();
  }
});

function dispatch(requestId: string, chatId: string | null, sentAt = today, freeAttempt = true) {
  return store.dispatch({ requestId, providerProfileId: 'profile', keyRevision: 'revision', chatId, branchId: chatId, purpose: 'chat', sentAt, freeAttempt });
}

describe('OpenRouterRequestStore', () => {
  test('settles exact charges idempotently without merging distinct attempts', () => {
    dispatch('a', 'direct'); dispatch('b', 'direct'); dispatch('c', 'direct');
    store.settle('a', { generationId: 'gen-a', cost: '0.100000000000000001', provider: 'route', cacheReadTokens: 7 });
    store.settle('a', { generationId: 'gen-a', cost: '9' });
    store.settle('b', { generationId: 'gen-a', cost: '0.100000000000000001' });
    store.settle('c', { generationId: 'gen-c', cost: '0.2' });
    const rows = store.listByChat('direct');
    expect(rows).toHaveLength(3);
    expect(rows.find((row) => row.requestId === 'b')?.cost).toBeNull();
    expect(rows.find((row) => row.requestId === 'a')?.provider).toBe('route');
    expect(store.chatTotal('direct')).toEqual({ knownCost: '0.300000000000000001', unknownCount: 1 });
    expect(store.listByChat('fork')).toHaveLength(0);
    expect(store.listByChat('import')).toHaveLength(0);
    db.delete(chatBranches).where(eq(chatBranches.id, 'direct')).run();
    expect(store.listByChat('direct')).toHaveLength(3);
  });

  test('persists cache evidence idempotently per dispatch', () => {
    dispatch('cache', 'fork', today, false);
    store.settle('cache', { cachePolicy: 'claude', cacheRequestTtl: '1h', cachePrefixIdentity: 'prefix', cacheRouteTag: 'route' });
    store.settle('cache', { cachePolicy: 'gemini', cacheRequestTtl: '5m', cachePrefixIdentity: 'other', cacheRouteTag: 'other' });
    expect(store.get('cache')).toMatchObject({ cachePolicy: 'claude', cacheRequestTtl: '1h', cachePrefixIdentity: 'prefix', cacheRouteTag: 'route' });
  });

  test('rolls back writes and retains only anonymous current-day free facts on either deletion path', () => {
    expect(() => db.transaction((tx) => {
      new OpenRouterRequestStore(tx).dispatch({ requestId: 'rollback', providerProfileId: 'profile', keyRevision: 'revision', chatId: null, branchId: null, purpose: 'chat', sentAt: today, freeAttempt: true });
      throw new Error('rollback');
    })).toThrow('rollback');
    expect(store.get('rollback')).toBeNull();
    db.insert(chatBranches).values({ id: 'direct', chatId: 'direct', label: 'direct', createdAt: today }).run();
    for (const chat of ['direct', 'cascade']) {
      dispatch(`${chat}-old`, chat, yesterday);
      dispatch(`${chat}-paid`, chat, today, false);
      dispatch(`${chat}-free`, chat);
      store.settle(`${chat}-free`, { generationId: `${chat}-generation`, cost: '3', provider: 'vendor', cachePolicy: 'claude', cacheRequestTtl: '5m', cachePrefixIdentity: 'sensitive-prefix', cacheRouteTag: 'route', cacheModel: 'model' });
    }
    dispatch('anonymous', null);
    db.delete(chats).where(eq(chats.id, 'direct')).run();
    db.delete(characters).where(eq(characters.id, 'cascade')).run();
    for (const chat of ['direct', 'cascade']) {
      expect(store.get(`${chat}-old`)).toBeNull();
      expect(store.get(`${chat}-paid`)).toBeNull();
      const row = store.get(`${chat}-free`);
      expect(row?.chatId).toBeNull();
      expect(row?.branchId).toBeNull();
      expect(row?.cost).toBeNull();
      expect(row?.generationId).toBeNull();
      expect(row?.provider).toBeNull();
      expect(row?.cachePolicy).toBeNull();
      expect(row?.cacheRequestTtl).toBeNull();
      expect(row?.cachePrefixIdentity).toBeNull();
      expect(row?.cacheRouteTag).toBeNull();
      expect(row?.cacheModel).toBeNull();
    }
    expect(store.get('anonymous')).not.toBeNull();
    expect(store.countFreeAttempts('profile', 'revision', today.slice(0, 10))).toBe(6);
    expect(store.countFreeAttempts('profile', 'other', today.slice(0, 10))).toBe(0);
  });
});
