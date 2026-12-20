import { describe, expect, test } from "bun:test";
import { isImplicitOnlyGemini } from "../src/provider-profile.js";

/** The one model-family predicate for implicit-only Gemini caching (owner ruling 2026-12-20,
 *  implicit cache report fix step 6): server and settings pane read this module, never a local copy. */
describe("isImplicitOnlyGemini", () => {
  test("matches the Gemini 4 family across separator and end-of-string boundaries", () => {
    expect(isImplicitOnlyGemini("google/gemini-4")).toBe(true);
    expect(isImplicitOnlyGemini("google/gemini-4-carbon")).toBe(true);
    expect(isImplicitOnlyGemini("google/gemini-4.neon")).toBe(true);
    expect(isImplicitOnlyGemini("google/gemini-4:argon")).toBe(true);
  });

  test("rejects other families and longer version numbers", () => {
    expect(isImplicitOnlyGemini("google/gemini-3-test")).toBe(false);
    expect(isImplicitOnlyGemini("google/gemini-40")).toBe(false);
    expect(isImplicitOnlyGemini("google/gemini-4x")).toBe(false);
    expect(isImplicitOnlyGemini("google/test")).toBe(false);
    expect(isImplicitOnlyGemini("openai/gpt-5.6")).toBe(false);
    expect(isImplicitOnlyGemini("")).toBe(false);
  });
});
