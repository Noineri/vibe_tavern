import { describe, expect, test } from "bun:test";
import * as domain from "../src/index.js";

describe("reasoning effort scale guards", () => {
  test("distinguishes the full VT scale, enabled choices, and native disable tokens", () => {
    expect(domain.ENABLED_REASONING_EFFORTS).toEqual([
      "lowest",
      "low",
      "medium",
      "high",
      "max",
    ]);
    expect(domain.NATIVE_REASONING_DISABLE_TOKENS).toEqual(["none", "off"]);
    expect(domain.isReasoningEffort("auto")).toBe(true);
    expect(domain.isReasoningEffort("off")).toBe(true);
    expect(domain.isReasoningEffort("lowest")).toBe(true);
    expect(domain.isReasoningEffort("xhigh")).toBe(false);
    expect(domain.isReasoningEffort("")).toBe(false);
    expect(domain.isEnabledReasoningEffort("auto")).toBe(false);
    expect(domain.isEnabledReasoningEffort("off")).toBe(false);
    expect(domain.isEnabledReasoningEffort("max")).toBe(true);
  });
});

describe("auto and unrecognized stored values", () => {
  test("auto and absent profile values remain separate from Off and send no override", () => {
    const mandatoryCaps: domain.ModelCapabilities = {
      reasoning: false,
      reasoningEffort: {
        supportedEfforts: ["low", "high"],
        mandatory: true,
        sources: { supportedEfforts: "catalog", mandatory: "catalog" },
      },
    };

    const explicitAuto = domain.resolveReasoningEffort({
      requested: domain.REASONING_EFFORT.auto,
      capabilities: mandatoryCaps,
      direction: "lower",
    });
    expect(explicitAuto.kind).toBe("auto");
    expect(explicitAuto.requested).toBe("auto");
    expect(explicitAuto.direction).toBe("lower");
    expect(explicitAuto.provenance.mandatory).toBe(true);
    expect(explicitAuto.provenance.orderedLadder).toEqual(["low", "high"]);

    const omitted = domain.resolveReasoningEffort({
      requested: undefined,
      capabilities: undefined,
    });
    expect(omitted.kind).toBe("auto");
    expect(omitted.requested).toBe("auto");
    expect(omitted.direction).toBe("higher");

    const nullRequested = domain.resolveReasoningEffort({
      requested: null,
      capabilities: mandatoryCaps,
    });
    expect(nullRequested.kind).toBe("auto");
    expect(nullRequested.requested).toBe("auto");
  });

  test("unrecognized legacy strings are never normalized to auto", () => {
    for (const raw of ["", "default", "legacy-custom", "xhigh", "HIGH"]) {
      const result = domain.resolveReasoningEffort({
        requested: raw,
        capabilities: { reasoningEffort: { supportedEfforts: ["low", "medium", "high", "xhigh"] } },
      });
      expect(result).toMatchObject({
        kind: "incompatible",
        requested: raw,
        direction: "higher",
        reason: "unrecognized-effort",
      });
    }
  });
});

describe("known ordered ladders", () => {
  test("exact low/medium/high matches stay stable regardless of direction and unsorted input", () => {
    const geminiLike: domain.ModelCapabilities = {
      reasoningEffort: {
        supportedEfforts: ["xhigh", "high", "medium", "low"],
        mandatory: true,
        defaultEffort: "medium",
        sources: {
          supportedEfforts: "catalog",
          mandatory: "catalog",
          defaultEffort: "catalog",
        },
      },
    };

    for (const direction of ["lower", "higher"] as const) {
      for (const requested of ["low", "medium", "high"] as const) {
        const result = domain.resolveReasoningEffort({
          requested,
          capabilities: geminiLike,
          direction,
        });
        expect(result).toMatchObject({
          kind: "resolved",
          requested,
          direction,
          match: "exact",
          nativeEffort: requested,
          source: "catalog",
        });
      }
    }
  });

  test("medium resolves to high with higher and low with lower on the real low/high/max hole", () => {
    const holeCaps: domain.ModelCapabilities = {
      reasoning: true,
      reasoningEffort: {
        supportedEfforts: ["max", "high", "low", "none"],
        defaultEnabled: true,
        defaultEffort: "high",
        sources: {
          supportedEfforts: "catalog",
          defaultEnabled: "catalog",
          defaultEffort: "catalog",
        },
      },
      sources: { reasoning: "catalog" },
    };

    const defaultHigher = domain.resolveReasoningEffort({
      requested: "medium",
      capabilities: holeCaps,
    });
    expect(defaultHigher).toMatchObject({
      kind: "resolved",
      requested: "medium",
      direction: "higher",
      match: "directed-fallback",
      nativeEffort: "high",
      source: "catalog",
    });

    const explicitLower = domain.resolveReasoningEffort({
      requested: "medium",
      capabilities: holeCaps,
      direction: "lower",
    });
    expect(explicitLower).toMatchObject({
      kind: "resolved",
      requested: "medium",
      direction: "lower",
      match: "directed-fallback",
      nativeEffort: "low",
      source: "catalog",
    });
  });

  test("sparse intermediate levels pick the nearest rung in the chosen direction", () => {
    const sparseLadder: domain.ModelCapabilities = {
      reasoningEffort: {
        supportedEfforts: ["minimal", "xhigh", "minimal"],
        sources: { supportedEfforts: "static" },
      },
    };
    const lowHole: domain.ModelCapabilities = {
      reasoningEffort: { supportedEfforts: ["minimal", "medium", "high"] },
    };
    const highHole: domain.ModelCapabilities = {
      reasoningEffort: { supportedEfforts: ["low", "medium", "xhigh"] },
    };

    expect(
      domain.resolveReasoningEffort({ requested: "low", capabilities: sparseLadder, direction: "higher" }),
    ).toMatchObject({ kind: "resolved", match: "directed-fallback", nativeEffort: "xhigh", source: "static" });
    expect(
      domain.resolveReasoningEffort({ requested: "high", capabilities: sparseLadder, direction: "lower" }),
    ).toMatchObject({ kind: "resolved", match: "directed-fallback", nativeEffort: "minimal", source: "static" });
    expect(
      domain.resolveReasoningEffort({ requested: "low", capabilities: lowHole, direction: "higher" }),
    ).toMatchObject({ kind: "resolved", match: "directed-fallback", nativeEffort: "medium" });
    expect(
      domain.resolveReasoningEffort({ requested: "low", capabilities: lowHole, direction: "lower" }),
    ).toMatchObject({ kind: "resolved", match: "directed-fallback", nativeEffort: "minimal" });
    expect(
      domain.resolveReasoningEffort({ requested: "high", capabilities: highHole, direction: "higher" }),
    ).toMatchObject({ kind: "resolved", match: "directed-fallback", nativeEffort: "xhigh" });
    expect(
      domain.resolveReasoningEffort({ requested: "high", capabilities: highHole, direction: "lower" }),
    ).toMatchObject({ kind: "resolved", match: "directed-fallback", nativeEffort: "medium" });
  });

  test("missing candidate on the chosen side is incompatible and never flips direction", () => {
    const highOnly: domain.ModelCapabilities = {
      reasoningEffort: {
        supportedEfforts: ["high", "max"],
        sources: { supportedEfforts: "vendor" },
      },
    };
    const lowOnly: domain.ModelCapabilities = {
      reasoningEffort: {
        supportedEfforts: ["minimal", "low"],
        sources: { supportedEfforts: "vendor" },
      },
    };
    const mediumOnly: domain.ModelCapabilities = {
      reasoningEffort: {
        supportedEfforts: ["medium"],
      },
    };

    expect(
      domain.resolveReasoningEffort({ requested: "low", capabilities: highOnly, direction: "lower" }),
    ).toMatchObject({
      kind: "incompatible",
      requested: "low",
      direction: "lower",
      reason: "no-candidate-in-direction",
      source: "vendor",
    });
    expect(
      domain.resolveReasoningEffort({ requested: "medium", capabilities: highOnly, direction: "lower" }),
    ).toMatchObject({
      kind: "incompatible",
      requested: "medium",
      direction: "lower",
      reason: "no-candidate-in-direction",
    });
    expect(
      domain.resolveReasoningEffort({ requested: "medium", capabilities: lowOnly, direction: "higher" }),
    ).toMatchObject({
      kind: "incompatible",
      requested: "medium",
      direction: "higher",
      reason: "no-candidate-in-direction",
    });
    expect(
      domain.resolveReasoningEffort({ requested: "high", capabilities: lowOnly, direction: "higher" }),
    ).toMatchObject({
      kind: "incompatible",
      requested: "high",
      direction: "higher",
      reason: "no-candidate-in-direction",
    });
    expect(
      domain.resolveReasoningEffort({ requested: "low", capabilities: mediumOnly, direction: "lower" }),
    ).toMatchObject({ kind: "incompatible", reason: "no-candidate-in-direction" });
    expect(
      domain.resolveReasoningEffort({ requested: "high", capabilities: mediumOnly, direction: "higher" }),
    ).toMatchObject({ kind: "incompatible", reason: "no-candidate-in-direction" });
  });

  test("lowest and max resolve to model-relative bottom and top enabled rungs", () => {
    const minimalToHigh: domain.ModelCapabilities = {
      reasoningEffort: { supportedEfforts: ["high", "medium", "low", "minimal"] },
    };
    const lowToXhigh: domain.ModelCapabilities = {
      reasoningEffort: { supportedEfforts: ["xhigh", "high", "medium", "low"] },
    };
    const deepseekWithNone: domain.ModelCapabilities = {
      reasoningEffort: { supportedEfforts: ["max", "high", "low", "none"] },
    };

    expect(domain.resolveReasoningEffort({ requested: "lowest", capabilities: minimalToHigh, direction: "higher" }))
      .toMatchObject({ kind: "resolved", match: "extremum", nativeEffort: "minimal" });
    expect(domain.resolveReasoningEffort({ requested: "max", capabilities: minimalToHigh, direction: "lower" }))
      .toMatchObject({ kind: "resolved", match: "extremum", nativeEffort: "high" });
    expect(domain.resolveReasoningEffort({ requested: "max", capabilities: lowToXhigh }))
      .toMatchObject({ kind: "resolved", match: "extremum", nativeEffort: "xhigh" });
    expect(domain.resolveReasoningEffort({ requested: "lowest", capabilities: deepseekWithNone }))
      .toMatchObject({ kind: "resolved", match: "extremum", nativeEffort: "low" });
    expect(domain.resolveReasoningEffort({ requested: "max", capabilities: deepseekWithNone }))
      .toMatchObject({ kind: "resolved", match: "extremum", nativeEffort: "max" });
  });
});

describe("strict Off semantics", () => {
  test("off uses a reported native disable token when reasoning is not mandatory", () => {
    const withNone: domain.ModelCapabilities = {
      reasoningEffort: {
        supportedEfforts: ["max", "high", "low", "none"],
        mandatory: false,
        sources: { supportedEfforts: "catalog", mandatory: "catalog" },
      },
    };
    const withOff: domain.ModelCapabilities = {
      reasoningEffort: { supportedEfforts: ["off", "low", "high"] },
    };

    expect(domain.resolveReasoningEffort({ requested: "off", capabilities: withNone })).toMatchObject({
      kind: "resolved",
      requested: "off",
      match: "disable-token",
      nativeEffort: "none",
      source: "catalog",
    });
    expect(domain.resolveReasoningEffort({ requested: "off", capabilities: withOff })).toMatchObject({
      kind: "resolved",
      requested: "off",
      match: "disable-token",
      nativeEffort: "off",
    });
  });

  test("off is incompatible when reasoning is mandatory and never falls back to an enabled rung", () => {
    const mandatoryCaps: domain.ModelCapabilities = {
      reasoningEffort: {
        supportedEfforts: ["xhigh", "high", "medium", "low"],
        mandatory: true,
        sources: { supportedEfforts: "catalog", mandatory: "catalog" },
      },
    };

    const result = domain.resolveReasoningEffort({ requested: "off", capabilities: mandatoryCaps });
    expect(result).toMatchObject({
      kind: "incompatible",
      requested: "off",
      reason: "reasoning-mandatory",
      source: "catalog",
    });
    expect(result.provenance.orderedLadder).toEqual(["low", "medium", "high", "xhigh"]);
  });

  test("off remains unknown rather than picking an enabled rung when a ladder omits disable tokens", () => {
    const deepseekStatic: domain.ModelCapabilities = {
      reasoning: true,
      reasoningEffort: {
        supportedEfforts: ["low", "high", "max"],
        defaultEnabled: true,
        sources: { supportedEfforts: "static", defaultEnabled: "static" },
      },
      sources: { reasoning: "static" },
    };

    const result = domain.resolveReasoningEffort({ requested: "off", capabilities: deepseekStatic });
    expect(result).toMatchObject({
      kind: "unknown",
      requested: "off",
      reason: "no-disable-token",
      source: "static",
    });
    expect(result.provenance.defaultEnabled).toBe(true);
    expect(result.provenance.orderedLadder).toEqual(["low", "high", "max"]);
  });

  test("off resolves cleanly without emitting a wire token when reasoning is known false", () => {
    const nonReasoning: domain.ModelCapabilities = {
      reasoning: false,
      sources: { reasoning: "vendor" },
    };

    expect(domain.resolveReasoningEffort({ requested: "off", capabilities: nonReasoning })).toMatchObject({
      kind: "resolved",
      requested: "off",
      match: "reasoning-unsupported",
      nativeEffort: undefined,
      source: "vendor",
    });
    for (const enabled of domain.ENABLED_REASONING_EFFORTS) {
      expect(domain.resolveReasoningEffort({ requested: enabled, capabilities: nonReasoning })).toMatchObject({
        kind: "incompatible",
        requested: enabled,
        reason: "reasoning-unsupported",
        source: "vendor",
      });
    }
  });
});

describe("sparse, empty, unknown, disable-only, and opaque ladders", () => {
  test("distinguishes absent ladders from explicitly empty ladders", () => {
    const unknownCaps = domain.resolveReasoningEffort({ requested: "max", capabilities: undefined });
    const sparseCaps = domain.resolveReasoningEffort({
      requested: "medium",
      capabilities: {
        reasoning: true,
        reasoningEffort: { mandatory: false, defaultEffort: "high" },
      },
    });
    const emptyCaps = domain.resolveReasoningEffort({
      requested: "max",
      capabilities: {
        reasoning: true,
        reasoningEffort: { supportedEfforts: [], sources: { supportedEfforts: "catalog" } },
      },
    });
    const emptyOff = domain.resolveReasoningEffort({
      requested: "off",
      capabilities: { reasoningEffort: { supportedEfforts: [] } },
    });

    expect(unknownCaps).toMatchObject({ kind: "unknown", requested: "max", reason: "absent-ladder" });
    expect(unknownCaps.provenance.supportedEffortsReported).toBe(false);
    expect(sparseCaps).toMatchObject({ kind: "unknown", requested: "medium", reason: "absent-ladder" });
    expect(sparseCaps.provenance.supportedEffortsReported).toBe(false);
    expect(sparseCaps.provenance.defaultEffort).toBe("high");
    expect(sparseCaps.provenance.mandatory).toBe(false);
    expect(emptyCaps).toMatchObject({ kind: "unknown", requested: "max", reason: "empty-ladder", source: "catalog" });
    expect(emptyCaps.provenance.supportedEffortsReported).toBe(true);
    expect(emptyOff).toMatchObject({ kind: "unknown", requested: "off", reason: "empty-ladder" });
  });

  test("disable-only ladders never satisfy enabled efforts", () => {
    const disableOnly: domain.ModelCapabilities = {
      reasoningEffort: { supportedEfforts: ["none"], sources: { supportedEfforts: "catalog" } },
    };

    expect(domain.resolveReasoningEffort({ requested: "off", capabilities: disableOnly })).toMatchObject({
      kind: "resolved",
      match: "disable-token",
      nativeEffort: "none",
    });
    for (const enabled of domain.ENABLED_REASONING_EFFORTS) {
      expect(domain.resolveReasoningEffort({ requested: enabled, capabilities: disableOnly })).toMatchObject({
        kind: "incompatible",
        requested: enabled,
        reason: "no-enabled-efforts",
        source: "catalog",
      });
    }
  });

  test("preserves future opaque rungs without inventing ranks or budgets", () => {
    const opaqueOnly: domain.ModelCapabilities = {
      reasoningEffort: { supportedEfforts: ["turbo-next"] },
    };
    const disableAndOpaque: domain.ModelCapabilities = {
      reasoningEffort: { supportedEfforts: ["none", "future-rung"] },
    };
    const mixedLadder: domain.ModelCapabilities = {
      reasoningEffort: { supportedEfforts: ["low", "turbo-next", "high"] },
    };

    for (const enabled of domain.ENABLED_REASONING_EFFORTS) {
      const opaqueResult = domain.resolveReasoningEffort({ requested: enabled, capabilities: opaqueOnly });
      expect(opaqueResult).toMatchObject({ kind: "unknown", requested: enabled, reason: "opaque-ladder" });
      expect(opaqueResult.provenance.opaqueEfforts).toEqual(["turbo-next"]);
    }
    expect(domain.resolveReasoningEffort({ requested: "off", capabilities: opaqueOnly })).toMatchObject({
      kind: "unknown",
      requested: "off",
      reason: "no-disable-token",
    });

    expect(domain.resolveReasoningEffort({ requested: "off", capabilities: disableAndOpaque })).toMatchObject({
      kind: "resolved",
      match: "disable-token",
      nativeEffort: "none",
    });
    const enabledOnDisableOpaque = domain.resolveReasoningEffort({ requested: "high", capabilities: disableAndOpaque });
    expect(enabledOnDisableOpaque).toMatchObject({ kind: "unknown", reason: "opaque-ladder" });
    expect(enabledOnDisableOpaque.provenance.opaqueEfforts).toEqual(["future-rung"]);
    expect(enabledOnDisableOpaque.provenance.disableTokens).toEqual(["none"]);

    const mixedMediumHigher = domain.resolveReasoningEffort({
      requested: "medium",
      capabilities: mixedLadder,
      direction: "higher",
    });
    expect(mixedMediumHigher).toMatchObject({ kind: "resolved", match: "directed-fallback", nativeEffort: "high" });
    expect(mixedMediumHigher.provenance.orderedLadder).toEqual(["low", "high"]);
    expect(mixedMediumHigher.provenance.opaqueEfforts).toEqual(["turbo-next"]);
    expect(domain.resolveReasoningEffort({ requested: "lowest", capabilities: mixedLadder }))
      .toMatchObject({ kind: "resolved", match: "extremum", nativeEffort: "low" });
    expect(domain.resolveReasoningEffort({ requested: "max", capabilities: mixedLadder }))
      .toMatchObject({ kind: "resolved", match: "extremum", nativeEffort: "high" });

    const duplicateOpaque = domain.resolveReasoningEffort({
      requested: "high",
      capabilities: { reasoningEffort: { supportedEfforts: ["turbo-next", "turbo-next", " "] } },
    });
    expect(duplicateOpaque.provenance.opaqueEfforts).toEqual(["turbo-next"]);

    const blankOnly = domain.resolveReasoningEffort({
      requested: "high",
      capabilities: { reasoningEffort: { supportedEfforts: ["", "  "] } },
    });
    expect(blankOnly).toMatchObject({ kind: "unknown", reason: "empty-ladder" });
  });

  test("preserves per-field provenance and handles legacy capability records without sources", () => {
    const legacy = domain.resolveReasoningEffort({
      requested: "medium",
      capabilities: { reasoning: true, reasoningEffort: { supportedEfforts: ["low", "high"] } },
      direction: "higher",
    });
    expect(legacy).toMatchObject({ kind: "resolved", match: "directed-fallback", nativeEffort: "high" });
    expect(legacy.kind === "resolved" ? legacy.source : "unexpected").toBeUndefined();
    expect(legacy.provenance.reasoning).toBe(true);
    expect(legacy.provenance.reasoningSource).toBeUndefined();
    expect(legacy.provenance.supportedEffortsSource).toBeUndefined();

    const mixedSources = domain.resolveReasoningEffort({
      requested: "medium",
      capabilities: {
        reasoning: true,
        sources: { reasoning: "vendor" },
        reasoningEffort: {
          supportedEfforts: ["low", "high"],
          defaultEffort: "high",
          defaultEnabled: true,
          mandatory: false,
          sources: {
            supportedEfforts: "catalog",
            defaultEffort: "catalog",
            defaultEnabled: "vendor",
            mandatory: "static",
          },
        },
      },
      direction: "lower",
    });
    expect(mixedSources).toMatchObject({
      kind: "resolved",
      nativeEffort: "low",
      source: "catalog",
      provenance: {
        reasoning: true,
        reasoningSource: "vendor",
        supportedEffortsReported: true,
        supportedEffortsSource: "catalog",
        orderedLadder: ["low", "high"],
        opaqueEfforts: [],
        disableTokens: [],
        defaultEffort: "high",
        defaultEffortSource: "catalog",
        defaultEnabled: true,
        defaultEnabledSource: "vendor",
        mandatory: false,
        mandatorySource: "static",
      },
    });
  });
});
