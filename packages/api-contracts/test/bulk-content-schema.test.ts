import { describe, expect, it } from "bun:test";
import { z } from "zod";
import {
  BULK_CONTENT_MAX_IDS,
  bulkContentActionSchema,
  bulkContentCountsSchema,
  bulkContentIdListSchema,
  bulkContentIdSchema,
  bulkContentItemResultSchema,
  bulkContentOutcomeSchema,
  bulkContentRequestConflictSchema,
  bulkContentResponseSchema,
  bulkContentResultSchema,
  bulkLoreEntryActionRequestSchema,
  bulkLoreEntryActionSchema,
  bulkLoreEntryRoleSchema,
  bulkLorebookActionRequestSchema,
} from "../src/schemas/bulk-content-schema.js";

/**
 * Characterization tests for the bulk content action contract (Wave 1,
 * BC-11). These pin the load-bearing constraints so a silent change is caught
 * here rather than in a broken request on either side of the wire:
 *   - the ID-list rules (nonempty, unique, bounded at BULK_CONTENT_MAX_IDS,
 *     trimmed, control-character free) and their exact 256-ID acceptance edge;
 *   - strictness: unknown keys and unknown actions are refused;
 *   - action/enabled pairing on both lore scopes;
 *   - BLR-1's entry-only `setRole` arm: one role of the three, no enabled
 *     flag, and the role forbidden on the other three actions — while the
 *     BOOK request keeps refusing `setRole` (plan: "Set role is entry-only");
 *   - the one-outcome-per-ID invariant as far as Zod reaches: unique result
 *     IDs and counts equal to the per-item tally (the request/response ID-set
 *     equality itself spans two documents and belongs to the wire layer);
 *   - the zero-write conflict arm carrying no per-item results.
 */

// --- helpers ----------------------------------------------------------------

/**
 * Asserts a `safeParse` result is a rejection and (defensively) that it carries
 * at least one issue. Generic over the parsed type so it works for any schema.
 */
function expectReject(result: z.ZodSafeParseResult<unknown>) {
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues.length).toBeGreaterThan(0);
  }
}

/** Type guard narrowing a safeParse result to its success branch (for asserting `.data`). */
function expectSuccessData<T>(result: z.ZodSafeParseResult<T>): T {
  expect(result.success).toBe(true);
  if (!result.success) throw new Error("expected success");
  return result.data;
}

// --- factories --------------------------------------------------------------

function validBookRequest() {
  return { action: "delete", lorebookIds: ["book-1", "book-2"] };
}

function validEntryRequest() {
  return { lorebookId: "book-1", action: "delete", entryIds: ["entry-1", "entry-2"] };
}

function validResult() {
  return {
    results: [
      { id: "row-1", outcome: "applied" },
      { id: "row-2", outcome: "unchanged" },
      { id: "row-3", outcome: "already-absent" },
      { id: "row-4", outcome: "failed", reason: "busy" },
    ],
    counts: { applied: 1, unchanged: 1, alreadyAbsent: 1, failed: 1 },
  };
}

/** N unique valid IDs — the exact chunk-size boundary fixture. */
function idBatch(count: number) {
  return Array.from({ length: count }, (_, index) => `id-${index}`);
}

// --- the shared maximum -------------------------------------------------------

describe("BULK_CONTENT_MAX_IDS", () => {
  it("is the 256-ID chunk size the later units split by", () => {
    expect(BULK_CONTENT_MAX_IDS).toBe(256);
  });
});

// --- ID lists ----------------------------------------------------------------

describe("bulkContentIdSchema", () => {
  it("accepts trimmed non-empty IDs", () => {
    expect(bulkContentIdSchema.safeParse("book-1").success).toBe(true);
  });

  it("rejects an empty or blank ID", () => {
    expectReject(bulkContentIdSchema.safeParse(""));
    expectReject(bulkContentIdSchema.safeParse("   "));
  });

  it("rejects an untrimmed ID", () => {
    expectReject(bulkContentIdSchema.safeParse(" book-1 "));
  });

  it("rejects control characters inside the ID", () => {
    expectReject(bulkContentIdSchema.safeParse("book\u0007-1"));
    expectReject(bulkContentIdSchema.safeParse("book\t1"));
    expectReject(bulkContentIdSchema.safeParse("book\n1"));
    expectReject(bulkContentIdSchema.safeParse("book\u007f1"));
  });

  it("rejects an ID longer than 256 characters", () => {
    expectReject(bulkContentIdSchema.safeParse("a".repeat(257)));
  });
});

describe("bulkContentIdListSchema", () => {
  it("accepts a single-ID list", () => {
    expect(bulkContentIdListSchema.safeParse(["book-1"]).success).toBe(true);
  });

  it("rejects an empty list", () => {
    expectReject(bulkContentIdListSchema.safeParse([]));
  });

  it("rejects duplicate IDs", () => {
    expectReject(bulkContentIdListSchema.safeParse(["book-1", "book-1"]));
  });

  it("rejects 257 IDs and accepts exactly 256", () => {
    expectReject(bulkContentIdListSchema.safeParse(idBatch(BULK_CONTENT_MAX_IDS + 1)));
    expectSuccessData(bulkContentIdListSchema.safeParse(idBatch(BULK_CONTENT_MAX_IDS)));
  });
});

// --- request schemas -----------------------------------------------------------

describe("bulkContentActionSchema", () => {
  it("accepts exactly delete, enable, disable", () => {
    expectSuccessData(bulkContentActionSchema.safeParse("delete"));
    expectSuccessData(bulkContentActionSchema.safeParse("enable"));
    expectSuccessData(bulkContentActionSchema.safeParse("disable"));
    expectReject(bulkContentActionSchema.safeParse("purge"));
    expectReject(bulkContentActionSchema.safeParse("setRole"));
  });
});

// --- BLR-1: the entry-only action vocabulary and the role it carries ─────────

describe("bulkLoreEntryActionSchema", () => {
  it("accepts the shared three plus setRole — setRole is entry-only, never a book action", () => {
    for (const action of ["delete", "enable", "disable", "setRole"]) {
      expectSuccessData(bulkLoreEntryActionSchema.safeParse(action));
    }
    expectReject(bulkLoreEntryActionSchema.safeParse("purge"));
    // The book scope keeps refusing setRole (pinned above); the entry scope
    // is the ONLY one that admits it (plan: "Set role is entry-only").
    expect(bulkLorebookActionRequestSchema.safeParse({
      action: "setRole",
      lorebookIds: ["book-1"],
      role: "user",
    }).success).toBe(false);
  });
});

describe("bulkLoreEntryRoleSchema", () => {
  it("accepts exactly the three domain roles", () => {
    for (const role of ["system", "user", "assistant"]) {
      expectSuccessData(bulkLoreEntryRoleSchema.safeParse(role));
    }
  });

  it("rejects any other role value — the batch action is stricter than the loose single-entry string", () => {
    expectReject(bulkLoreEntryRoleSchema.safeParse("supervisor"));
    expectReject(bulkLoreEntryRoleSchema.safeParse("System"));
    expectReject(bulkLoreEntryRoleSchema.safeParse(""));
    expectReject(bulkLoreEntryRoleSchema.safeParse(123));
  });
});

describe("bulkLorebookActionRequestSchema", () => {
  it("parses a delete request with no enabled flag", () => {
    expectSuccessData(bulkLorebookActionRequestSchema.safeParse(validBookRequest()));
  });

  it("parses enable and disable with a matching enabled flag", () => {
    expectSuccessData(bulkLorebookActionRequestSchema.safeParse({ action: "enable", lorebookIds: ["book-1"], enabled: true }));
    expectSuccessData(bulkLorebookActionRequestSchema.safeParse({ action: "disable", lorebookIds: ["book-1"], enabled: false }));
  });

  it("rejects a flag action whose enabled flag is missing or contradicts the action", () => {
    expectReject(bulkLorebookActionRequestSchema.safeParse({ action: "enable", lorebookIds: ["book-1"] }));
    expectReject(bulkLorebookActionRequestSchema.safeParse({ action: "enable", lorebookIds: ["book-1"], enabled: false }));
    expectReject(bulkLorebookActionRequestSchema.safeParse({ action: "disable", lorebookIds: ["book-1"], enabled: true }));
  });

  it("rejects delete carrying an enabled flag", () => {
    expectReject(bulkLorebookActionRequestSchema.safeParse({ ...validBookRequest(), enabled: true }));
  });

  it("rejects an unknown action", () => {
    expectReject(bulkLorebookActionRequestSchema.safeParse({ action: "purge", lorebookIds: ["book-1"] }));
  });

  it("rejects an unknown key (strict)", () => {
    expectReject(bulkLorebookActionRequestSchema.safeParse({ ...validBookRequest(), extra: 1 }));
  });

  it("rejects empty, duplicate and over-limit ID lists", () => {
    expectReject(bulkLorebookActionRequestSchema.safeParse({ action: "delete", lorebookIds: [] }));
    expectReject(bulkLorebookActionRequestSchema.safeParse({ action: "delete", lorebookIds: ["book-1", "book-1"] }));
    expectReject(bulkLorebookActionRequestSchema.safeParse({ action: "delete", lorebookIds: idBatch(BULK_CONTENT_MAX_IDS + 1) }));
  });

  it("rejects a blank or control-character ID", () => {
    expectReject(bulkLorebookActionRequestSchema.safeParse({ action: "delete", lorebookIds: ["book-1", "   "] }));
    expectReject(bulkLorebookActionRequestSchema.safeParse({ action: "delete", lorebookIds: ["book-1", "book\u00021"] }));
  });
});

describe("bulkLoreEntryActionRequestSchema", () => {
  it("parses a delete request scoped to one book", () => {
    expectSuccessData(bulkLoreEntryActionRequestSchema.safeParse(validEntryRequest()));
  });

  it("parses enable and disable with a matching enabled flag", () => {
    expectSuccessData(bulkLoreEntryActionRequestSchema.safeParse({ lorebookId: "book-1", action: "enable", entryIds: ["entry-1"], enabled: true }));
    expectSuccessData(bulkLoreEntryActionRequestSchema.safeParse({ lorebookId: "book-1", action: "disable", entryIds: ["entry-1"], enabled: false }));
  });

  it("rejects a request without the book scope key", () => {
    const { lorebookId: _scopeKey, ...scopeless } = validEntryRequest();
    expectReject(bulkLoreEntryActionRequestSchema.safeParse(scopeless));
  });

  it("rejects an unknown key (strict)", () => {
    expectReject(bulkLoreEntryActionRequestSchema.safeParse({ ...validEntryRequest(), extra: 1 }));
  });

  it("rejects an unknown action and delete carrying an enabled flag", () => {
    expectReject(bulkLoreEntryActionRequestSchema.safeParse({ ...validEntryRequest(), action: "purge" }));
    expectReject(bulkLoreEntryActionRequestSchema.safeParse({ ...validEntryRequest(), enabled: false }));
  });

  // BLR-1: the setRole arm — one role of the three plus the entry IDs of one
  // book, and nothing else. Every pairing violation refuses the whole chunk
  // before any write (plan row BLR-1_entry_role_action).
  it("parses a setRole request for each of the three roles", () => {
    for (const role of ["system", "user", "assistant"] as const) {
      const parsed = expectSuccessData(
        bulkLoreEntryActionRequestSchema.safeParse({
          lorebookId: "book-1",
          action: "setRole",
          entryIds: ["entry-1", "entry-2"],
          role,
        }),
      );
      expect(parsed.action).toBe("setRole");
      // Narrow the union to the setRole arm so `role` is typed and asserted.
      if (parsed.action !== "setRole") throw new Error("expected the setRole arm");
      expect(parsed.role).toBe(role);
    }
  });

  it("rejects setRole without a role", () => {
    expectReject(bulkLoreEntryActionRequestSchema.safeParse({
      lorebookId: "book-1",
      action: "setRole",
      entryIds: ["entry-1"],
    }));
  });

  it("rejects an invalid role on setRole", () => {
    expectReject(bulkLoreEntryActionRequestSchema.safeParse({
      lorebookId: "book-1",
      action: "setRole",
      entryIds: ["entry-1"],
      role: "supervisor",
    }));
  });

  it("rejects setRole carrying an enabled flag, and the flag actions carrying a role", () => {
    expectReject(bulkLoreEntryActionRequestSchema.safeParse({
      lorebookId: "book-1",
      action: "setRole",
      entryIds: ["entry-1"],
      role: "user",
      enabled: true,
    }));
    for (const action of ["delete", "enable", "disable"]) {
      expectReject(bulkLoreEntryActionRequestSchema.safeParse({
        lorebookId: "book-1",
        action,
        entryIds: ["entry-1"],
        ...(action === "delete" ? {} : { enabled: action === "enable" }),
        role: "user",
      }));
    }
  });

  it("rejects an unknown key on the setRole arm and a setRole request without the book scope key", () => {
    expectReject(bulkLoreEntryActionRequestSchema.safeParse({
      lorebookId: "book-1",
      action: "setRole",
      entryIds: ["entry-1"],
      role: "user",
      extra: 1,
    }));
    expectReject(bulkLoreEntryActionRequestSchema.safeParse({
      action: "setRole",
      entryIds: ["entry-1"],
      role: "user",
    }));
  });

  it("rejects empty, duplicate and over-limit entry ID lists on the setRole arm", () => {
    expectReject(bulkLoreEntryActionRequestSchema.safeParse({
      lorebookId: "book-1",
      action: "setRole",
      entryIds: [],
      role: "user",
    }));
    expectReject(bulkLoreEntryActionRequestSchema.safeParse({
      lorebookId: "book-1",
      action: "setRole",
      entryIds: ["entry-1", "entry-1"],
      role: "user",
    }));
    expectReject(bulkLoreEntryActionRequestSchema.safeParse({
      lorebookId: "book-1",
      action: "setRole",
      entryIds: idBatch(BULK_CONTENT_MAX_IDS + 1),
      role: "user",
    }));
  });
});

// --- per-item outcomes ---------------------------------------------------------

describe("bulkContentOutcomeSchema", () => {
  it("accepts exactly the four outcome values", () => {
    for (const outcome of ["applied", "unchanged", "already-absent", "failed"]) {
      expectSuccessData(bulkContentOutcomeSchema.safeParse(outcome));
    }
    expectReject(bulkContentOutcomeSchema.safeParse("skipped"));
  });
});

describe("bulkContentItemResultSchema", () => {
  it("accepts each outcome value on a row", () => {
    expectSuccessData(bulkContentItemResultSchema.safeParse({ id: "row-1", outcome: "applied" }));
    expectSuccessData(bulkContentItemResultSchema.safeParse({ id: "row-1", outcome: "unchanged" }));
    expectSuccessData(bulkContentItemResultSchema.safeParse({ id: "row-1", outcome: "already-absent" }));
    expectSuccessData(bulkContentItemResultSchema.safeParse({ id: "row-1", outcome: "failed", reason: "busy" }));
  });

  it("requires a reason code on a failed row and forbids it elsewhere", () => {
    expectReject(bulkContentItemResultSchema.safeParse({ id: "row-1", outcome: "failed" }));
    expectReject(bulkContentItemResultSchema.safeParse({ id: "row-1", outcome: "applied", reason: "busy" }));
  });

  it("rejects free text as a failure reason", () => {
    expectReject(bulkContentItemResultSchema.safeParse({ id: "row-1", outcome: "failed", reason: "server said no" }));
  });

  it("lets an applied row carry cleanup warnings without changing the outcome", () => {
    const parsed = expectSuccessData(
      bulkContentItemResultSchema.safeParse({ id: "row-1", outcome: "applied", warnings: ["cascaded-children"] }),
    );
    expect(parsed.outcome).toBe("applied");
    expect(parsed.warnings).toEqual(["cascaded-children"]);
    expect(parsed.reason).toBeUndefined();
  });

  it("forbids warnings on non-applied rows and duplicate warning codes", () => {
    expectReject(bulkContentItemResultSchema.safeParse({ id: "row-1", outcome: "unchanged", warnings: ["cascaded-children"] }));
    expectReject(bulkContentItemResultSchema.safeParse({ id: "row-1", outcome: "failed", reason: "busy", warnings: ["cascaded-children"] }));
    expectReject(bulkContentItemResultSchema.safeParse({ id: "row-1", outcome: "applied", warnings: ["cascaded-children", "cascaded-children"] }));
  });

  it("rejects an unknown warning code, outcome, or ID shape", () => {
    expectReject(bulkContentItemResultSchema.safeParse({ id: "row-1", outcome: "applied", warnings: ["file-synced"] }));
    expectReject(bulkContentItemResultSchema.safeParse({ id: "row-1", outcome: "rolled-back" }));
    expectReject(bulkContentItemResultSchema.safeParse({ id: "   ", outcome: "applied" }));
  });
});

// --- counts and the one-outcome-per-ID invariant ---------------------------------

describe("bulkContentCountsSchema", () => {
  it("rejects negative or fractional counts", () => {
    expectReject(bulkContentCountsSchema.safeParse({ applied: -1, unchanged: 0, alreadyAbsent: 0, failed: 0 }));
    expectReject(bulkContentCountsSchema.safeParse({ applied: 1.5, unchanged: 0, alreadyAbsent: 0, failed: 0 }));
  });
});

describe("bulkContentResultSchema", () => {
  it("parses a result whose counts equal the per-item tally", () => {
    expectSuccessData(bulkContentResultSchema.safeParse(validResult()));
  });

  it("rejects counts that disagree with any outcome tally", () => {
    expectReject(bulkContentResultSchema.safeParse({ ...validResult(), counts: { applied: 2, unchanged: 1, alreadyAbsent: 1, failed: 1 } }));
    expectReject(bulkContentResultSchema.safeParse({ ...validResult(), counts: { applied: 1, unchanged: 1, alreadyAbsent: 0, failed: 1 } }));
  });

  it("rejects a duplicated result ID — one outcome per input ID", () => {
    expectReject(
      bulkContentResultSchema.safeParse({
        results: [
          { id: "row-1", outcome: "applied" },
          { id: "row-1", outcome: "unchanged" },
        ],
        counts: { applied: 1, unchanged: 1, alreadyAbsent: 0, failed: 0 },
      }),
    );
  });

  it("mirrors the request bounds: empty and over-256 result lists are rejected", () => {
    expectReject(bulkContentResultSchema.safeParse({ results: [], counts: { applied: 0, unchanged: 0, alreadyAbsent: 0, failed: 0 } }));
    const oversized = idBatch(BULK_CONTENT_MAX_IDS + 1).map((id) => ({ id, outcome: "applied" }));
    expectReject(
      bulkContentResultSchema.safeParse({
        results: oversized,
        counts: { applied: BULK_CONTENT_MAX_IDS + 1, unchanged: 0, alreadyAbsent: 0, failed: 0 },
      }),
    );
  });

  it("rejects an unknown key (strict)", () => {
    expectReject(bulkContentResultSchema.safeParse({ ...validResult(), extra: 1 }));
  });
});

// --- the zero-write conflict arm -------------------------------------------------

describe("bulkContentRequestConflictSchema", () => {
  it("parses a busy or scope conflict with no per-item results", () => {
    const busy = expectSuccessData(bulkContentRequestConflictSchema.safeParse({ conflict: "busy" }));
    expect(busy).not.toHaveProperty("results");
    expectSuccessData(bulkContentRequestConflictSchema.safeParse({ conflict: "scope", detail: "One of the books is not yours." }));
  });

  it("rejects an unknown conflict code and free text as a code", () => {
    expectReject(bulkContentRequestConflictSchema.safeParse({ conflict: "locked" }));
    expectReject(bulkContentRequestConflictSchema.safeParse({ conflict: "the chat is generating" }));
  });

  it("rejects per-item fields and an empty detail (strict)", () => {
    expectReject(bulkContentRequestConflictSchema.safeParse({ conflict: "busy", results: [] }));
    expectReject(bulkContentRequestConflictSchema.safeParse({ conflict: "busy", detail: "" }));
  });
});

// --- the response union -----------------------------------------------------------

describe("bulkContentResponseSchema", () => {
  it("parses the done arm with the nested per-item result", () => {
    const parsed = expectSuccessData(bulkContentResponseSchema.safeParse({ status: "done", result: validResult() }));
    expect(parsed.status).toBe("done");
    if (parsed.status === "done") {
      expect(parsed.result.results).toHaveLength(4);
    }
  });

  it("parses the conflict arm carrying no per-item results", () => {
    const parsed = expectSuccessData(bulkContentResponseSchema.safeParse({ status: "conflict", conflict: "busy" }));
    expect(parsed.status).toBe("conflict");
    expect(parsed).not.toHaveProperty("result");
  });

  it("keeps the count-tally refinement reachable through the done arm", () => {
    expectReject(
      bulkContentResponseSchema.safeParse({
        status: "done",
        result: { ...validResult(), counts: { applied: 0, unchanged: 1, alreadyAbsent: 1, failed: 1 } },
      }),
    );
  });

  it("rejects an unknown status", () => {
    expectReject(bulkContentResponseSchema.safeParse({ status: "partial", result: validResult() }));
  });
});
