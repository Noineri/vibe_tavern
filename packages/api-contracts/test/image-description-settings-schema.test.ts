import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { IMAGE_DESCRIPTION_MODE } from "@vibe-tavern/domain";
import type { ImageDescriptionSetting } from "@vibe-tavern/domain";
import {
  imageDescriptionSelectionSchema,
  imageDescriptionSettingSchema,
  imageDescriptionTargetSchema,
} from "../src/schemas/image-description-settings-schema.js";

/**
 * Contract tests for the global image-description setting (NI-21).
 *
 * Pins the atomic setting value the whole wave shares: `null` is the legacy
 * unset sentinel (SQL NULL compatibility — old settings keep their per-profile
 * legacy assignment), a record carries the policy mode plus the exact
 * provider+model pair, and a record with `target: null` is an explicit clear
 * that must stay distinct from the legacy sentinel (clearing never re-enables
 * legacy assignments). A silent widening (a partial pair, a second editable
 * pointer, an unknown mode, a sloppy key) fails here rather than as a broken
 * save on either side of the wire.
 *
 * Pattern mirrors `script-safety-settings-schema.test.ts`: `safeParse`
 * everywhere for rejections, `expectReject`/`expectData` helpers, one
 * constraint mutated per `it`. Positives also go through `.parse()` typed as
 * the domain record so the schema's output is pinned to `@vibe-tavern/domain`'s
 * types, not a parallel wire vocabulary.
 */

// --- helpers ----------------------------------------------------------------

function expectReject(result: z.ZodSafeParseResult<unknown>) {
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues.length).toBeGreaterThan(0);
  }
}

function expectData(result: z.ZodSafeParseResult<unknown>): unknown {
  expect(result.success).toBe(true);
  if (!result.success) throw new Error("expected success but parse failed");
  return result.data;
}

const TARGET = { providerProfileId: "profile-1", model: "vision-model" };

// --- imageDescriptionTargetSchema (the exact pair) ---------------------------

describe("imageDescriptionTargetSchema (the exact pair)", () => {
  it("accepts one complete provider+model pair", () => {
    const target: { providerProfileId: string; model: string } = imageDescriptionTargetSchema.parse(TARGET);
    expect(target.providerProfileId).toBe("profile-1");
    expect(target.model).toBe("vision-model");
  });

  it("rejects a partial pair (each key alone)", () => {
    expectReject(imageDescriptionTargetSchema.safeParse({ providerProfileId: "profile-1" }));
    expectReject(imageDescriptionTargetSchema.safeParse({ model: "vision-model" }));
    expectReject(imageDescriptionTargetSchema.safeParse({}));
  });

  it("rejects unknown keys inside the pair (strict — no second editable pointer)", () => {
    expectReject(imageDescriptionTargetSchema.safeParse({ ...TARGET, visionModel: "vision-model" }));
  });
});

// --- imageDescriptionSettingSchema (the whole atomic value) ------------------

describe("imageDescriptionSettingSchema (the whole atomic value)", () => {
  it("accepts the legacy unset sentinel (null) and parses it back as null", () => {
    const data: ImageDescriptionSetting = imageDescriptionSettingSchema.parse(null);
    expect(data).toBeNull();
  });

  it("accepts a configured record in each of the three policy modes", () => {
    for (const mode of Object.values(IMAGE_DESCRIPTION_MODE)) {
      const data: ImageDescriptionSetting = imageDescriptionSettingSchema.parse({ mode, target: TARGET });
      if (data === null) throw new Error("a configured record must parse to a record");
      expect(data.mode).toBe(mode);
      expect(data.target).toEqual(TARGET);
    }
  });

  it("accepts an explicitly cleared record (mode kept, target null)", () => {
    const data: ImageDescriptionSetting = imageDescriptionSettingSchema.parse({
      mode: IMAGE_DESCRIPTION_MODE.whenNeeded,
      target: null,
    });
    expect(data).not.toBeNull();
    if (data === null) throw new Error("a cleared record must parse to a record");
    expect(data.mode).toBe(IMAGE_DESCRIPTION_MODE.whenNeeded);
    expect(data.target).toBeNull();
    // The distinction the contract demands: an explicit clear is NOT the
    // legacy unset sentinel.
    expect(expectData(imageDescriptionSettingSchema.safeParse(null))).not.toEqual(data);
  });

  it("rejects an unknown policy mode", () => {
    expectReject(imageDescriptionSettingSchema.safeParse({ mode: "sometimes", target: TARGET }));
    expectReject(imageDescriptionSettingSchema.safeParse({ mode: "", target: TARGET }));
    expectReject(imageDescriptionSettingSchema.safeParse({ mode: null, target: TARGET }));
  });

  it("rejects a record without a mode or without the target key", () => {
    expectReject(imageDescriptionSettingSchema.safeParse({ target: TARGET }));
    expectReject(imageDescriptionSettingSchema.safeParse({ mode: IMAGE_DESCRIPTION_MODE.always }));
    expectReject(imageDescriptionSelectionSchema.safeParse({}));
  });

  it("rejects a non-object target", () => {
    expectReject(imageDescriptionSettingSchema.safeParse({ mode: IMAGE_DESCRIPTION_MODE.always, target: "profile-1" }));
    expectReject(imageDescriptionSettingSchema.safeParse({ mode: IMAGE_DESCRIPTION_MODE.always, target: 42 }));
    expectReject(imageDescriptionSettingSchema.safeParse({ mode: IMAGE_DESCRIPTION_MODE.always, target: [] }));
  });

  it("rejects unknown keys at the top level (strict)", () => {
    expectReject(
      imageDescriptionSettingSchema.safeParse({ mode: IMAGE_DESCRIPTION_MODE.always, target: TARGET, autoSelect: true }),
    );
  });

  it("rejects anything that is neither null nor a record", () => {
    expectReject(imageDescriptionSettingSchema.safeParse(42));
    expectReject(imageDescriptionSettingSchema.safeParse("when_needed"));
    expectReject(imageDescriptionSettingSchema.safeParse({}));
    expectReject(imageDescriptionSettingSchema.safeParse([]));
    expectReject(imageDescriptionSettingSchema.safeParse(undefined));
  });

  it("round-trips through JSON unchanged (the persistence seam)", () => {
    const values: unknown[] = [
      null,
      { mode: IMAGE_DESCRIPTION_MODE.manualOnly, target: TARGET },
      { mode: IMAGE_DESCRIPTION_MODE.whenNeeded, target: null },
    ];
    for (const value of values) {
      const round = JSON.parse(JSON.stringify(value));
      expect(round).toEqual(value);
      expect(expectData(imageDescriptionSettingSchema.safeParse(round))).toEqual(value);
    }
  });
});
