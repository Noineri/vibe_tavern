import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDb, type AppDb } from "../src/db-connection.js";
import { registerSidechatSearchFunctions } from "../src/sidechat-search-functions.js";

// L1: (1) derived vt- temp roots only; (2) no globals/registries/env mutated;
// (3) synchronous SQL and awaited opens, no sleeps; (4) runtime join/tmpdir;
// (5) no mocks or ordering assumptions; (6) final query/schema observations;
// (7) isolated createDb fixtures, one real-path parity check, preload cleanup.

function matches(db: AppDb, content: string | null | number, q: string | null | number): number {
  return db.$client.query<{ matched: number }, [typeof content, typeof q]>(
    "SELECT sidechat_search_matches(?, ?) AS matched",
  ).get(content, q)!.matched;
}

test("every real, memory-cloned, file-cloned and reopened connection installs the same Unicode predicate", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-sidechat-functions-"));
  const path = join(root, "fixture.db");
  const real = await createDb(":memory:", undefined, { realMigrations: true });
  const first = await createDb(":memory:");
  const second = await createDb(":memory:");
  const file = await createDb(path);
  const reopened = await createDb(path);
  for (const db of [real, first, second, file, reopened]) {
    expect(matches(db, "\u042f \u0414\u041e\u041c alphabet", '"\u044f \u0434\u043e\u043c" PHAB')).toBe(1);
    expect(matches(db, "\u0130AB", "i\u0307ab")).toBe(1);
    expect(matches(db, "\u1c90\u1c91\u1c92", "\u10d0\u10d1\u10d2")).toBe(1);
    expect(matches(db, "alphabet", "alpha q")).toBe(0);
  }
});

test("the predicate retains AND, exact phrase whitespace, short terms and literal operators", async () => {
  const db = await createDb(":memory:");
  for (const [content, q, expected] of [
    ["ba", "a b", 1],
    ["alpha q", "alpha q", 1],
    ["alpha", "alpha q", 0],
    ["say hi", '"say hi"', 1],
    ["say  hi", '"say hi"', 0],
    ['say "hi"', '"say ""hi"""', 1],
    ["%_ * OR NOT NEAR", "%_ * OR NOT NEAR", 1],
    ["anything", "%_ * OR NOT NEAR", 0],
    ["\u0451\u0436\u0438\u043a", "\u0435\u0436\u0438\u043a", 0],
    ["\u00e9ab", "e\u0301ab", 0],
  ] as const) expect(matches(db, content, q)).toBe(expected);
});

test("invalid or nontext arguments never become match-all, including after a cached valid query", async () => {
  const db = await createDb(":memory:");
  expect(matches(db, "alpha", "alpha")).toBe(1);
  for (const q of ["", "  ", "ab", '"alpha', '""', "a".repeat(257), null, 123]) {
    expect(matches(db, "alpha", q)).toBe(0);
  }
  expect(matches(db, null, "alpha")).toBe(0);
  expect(matches(db, 123, "alpha")).toBe(0);
  expect(matches(db, "alpha", "alpha")).toBe(1);
});

test("registration is idempotent, connection-local and operationally deterministic", async () => {
  const db = await createDb(":memory:");
  registerSidechatSearchFunctions(db.$client);
  registerSidechatSearchFunctions(db.$client);
  db.$client.exec("CREATE TEMP TABLE predicate_fixture(content TEXT)");
  // SQLite refuses this expression index unless the function is deterministic.
  db.$client.exec("CREATE INDEX predicate_fixture_match ON predicate_fixture(sidechat_search_matches(content, 'alpha'))");
  db.$client.query("INSERT INTO predicate_fixture(content) VALUES(?)").run("alpha");
  expect(db.$client.query("SELECT content FROM predicate_fixture WHERE sidechat_search_matches(content, 'alpha') = 1").all()).toEqual([{ content: "alpha" }]);
  const other = await createDb(":memory:");
  expect(matches(other, "beta", "alpha")).toBe(0);
  expect(matches(db, "alpha", "alpha")).toBe(1);
});
