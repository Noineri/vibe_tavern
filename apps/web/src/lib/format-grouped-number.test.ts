/**
 * `formatGroupedNumber`'s own boundary: what the interface languages'
 * formatters actually produce (the CLDR shapes). The restore-progress
 * display's sentence test (data-settings-section.test.tsx) builds its
 * expected sentences THROUGH this function — so it pins the display↔formatter
 * wiring; this file pins the formatter↔language contract underneath it: the
 * English comma, the Russian no-break space (U+00A0), and five-digit inputs
 * grouping at all (the owner's live defect read five bare digits in a row).
 */
import { describe, expect, test } from "bun:test";
import { formatGroupedNumber } from "./format-grouped-number.js";

describe("formatGroupedNumber", () => {
  test("the English formatter groups five digits with the comma", () => {
    expect(formatGroupedNumber(12_345, "en")).toBe("12,345");
    expect(formatGroupedNumber(67_890, "en")).toBe("67,890");
  });

  test("the Russian formatter groups five digits with the no-break space", () => {
    expect(formatGroupedNumber(12_345, "ru")).toBe("12\u00A0345");
    expect(formatGroupedNumber(67_890, "ru")).toBe("67\u00A0890");
  });

  test("the two languages separate their groups differently", () => {
    expect(formatGroupedNumber(12_345, "en")).not.toBe(formatGroupedNumber(12_345, "ru"));
  });

  test("small counts stay bare digits — grouping never decorates them", () => {
    expect(formatGroupedNumber(3, "en")).toBe("3");
    expect(formatGroupedNumber(40, "ru")).toBe("40");
  });
});
