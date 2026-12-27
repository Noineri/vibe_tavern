// hygiene:allow-abs-path-inputs — the absolute-path spellings ARE the test
// data: the schema's whole job is refusing relative paths, so the inputs
// quote drive/root spellings as wire-shape data, never as file locations.
import { describe, expect, test } from "bun:test";

import { fsOpenPathRequestSchema } from "../src/index.js";

/**
 * The host fs route family's contract tests (DS-13 part 4's addition): the
 * `POST /api/fs/open-path` request shape. The supervisor's pinned case: a
 * relative path refuses ON THE SCHEMA — the one host route that opens a
 * client-named path checks the shape before anything else does. Absolute
 * spellings across the server's platforms accept; a bare drive prefix is
 * not a path; a strict body refuses extra keys.
 */
describe("fsOpenPathRequestSchema", () => {
	test("accepts absolute directory paths in both platform spellings", () => {
		expect(fsOpenPathRequestSchema.safeParse({ path: "E:/VibeTavern" }).success).toBe(true);
		expect(fsOpenPathRequestSchema.safeParse({ path: "E:\\VibeTavern" }).success).toBe(true);
		expect(fsOpenPathRequestSchema.safeParse({ path: "/mnt/backup/vt" }).success).toBe(true);
	});

	test("refuses a relative path", () => {
		expect(fsOpenPathRequestSchema.safeParse({ path: "VibeTavern" }).success).toBe(false);
		expect(fsOpenPathRequestSchema.safeParse({ path: "backups/old" }).success).toBe(false);
		expect(fsOpenPathRequestSchema.safeParse({ path: "./here" }).success).toBe(false);
		expect(fsOpenPathRequestSchema.safeParse({ path: "../up" }).success).toBe(false);
	});

	test("refuses the empty path, a bare drive prefix, and any extra key (strict)", () => {
		expect(fsOpenPathRequestSchema.safeParse({ path: "" }).success).toBe(false);
		expect(fsOpenPathRequestSchema.safeParse({ path: "E:" }).success).toBe(false);
		expect(fsOpenPathRequestSchema.safeParse({ path: "E:/VibeTavern", extra: 1 }).success).toBe(false);
	});
});
