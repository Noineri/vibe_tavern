import { Hono } from "hono";
import type { LorebookRuntimeApi } from "../contract/runtime-api.js";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import * as schemas from "@vibe-tavern/api-contracts";

export function createLorebookRoutes(runtime: LorebookRuntimeApi) {
  return new Hono()
    .get("/api/lorebooks/all", async (c) => {
      return c.json(await runtime.listAllLorebooks());
    })
    // «Текущие» (LOREBOOK_LIST_FILTERS_REPORT step 2): lorebooks participating
    // in a chat — the pipeline's own binding rules, attached-list semantics.
    .get("/api/lorebooks/participating", zValidator("query", z.object({ chatId: z.string().min(1) })), async (c) => {
      const { chatId } = c.req.valid("query");
      return c.json(await runtime.listParticipatingLorebooks(chatId));
    })
    .get("/api/lorebooks", async (c) => {
      const scopeType = c.req.query("scopeType") ?? "entity";
      const ownerId = c.req.query("ownerId") ?? undefined;
      return c.json(await runtime.listLorebooks(scopeType, ownerId));
    })
    .post("/api/lorebooks", zValidator("json", schemas.createLorebookSchema), async (c) => {
      const body = c.req.valid("json");
      return c.json(await runtime.createLorebook(body), 201);
    })
    // ── Bulk content actions (BC-22) ────────────────────────────────────
    // Both endpoints answer with the discriminated BC-11 body whatever HTTP
    // status they pair with (the contract's own wording): the client parses it
    // status-independently, and unwrapRpc throws on any non-ok — so conflicts
    // ride 200 and land in the runner's typed zero-write conflict arm instead
    // of its "ambiguous" one.
    .post("/api/lorebooks/bulk", zValidator("json", schemas.bulkLorebookActionRequestSchema), async (c) => {
      const body = c.req.valid("json");
      return c.json(await runtime.bulkMutateLorebooks(body));
    })
    .patch("/api/lorebooks/:lorebookId", zValidator("json", schemas.updateLorebookMetaSchema), async (c) => {
      const body = c.req.valid("json");
      return c.json(
        await runtime.updateLorebookMeta(c.req.param("lorebookId"), body),
      );
    })
    .delete("/api/lorebooks/:lorebookId", async (c) => {
      await runtime.deleteLorebook(c.req.param("lorebookId"));
      return c.json({ ok: true });
    })
    .post("/api/lorebooks/:lorebookId/test-activation", zValidator("json", schemas.testActivationSchema), async (c) => {
      const body = c.req.valid("json");
      return c.json(
        await runtime.testLoreActivation(c.req.param("lorebookId"), body),
      );
    })
    .get("/api/lorebooks/:lorebookId/entries", async (c) => {
      return c.json(await runtime.listLoreEntries(c.req.param("lorebookId")));
    })
    .post("/api/lorebooks/:lorebookId/entries", zValidator("json", schemas.createLoreEntrySchema), async (c) => {
      const body = c.req.valid("json");
      return c.json(await runtime.createLoreEntry(c.req.param("lorebookId"), body));
    })
    // Entries bulk (BC-22): the PATH parameter is the scope key — explicit
    // scope keys only, nothing inferred from an "active" editor. A body that
    // names a different book is refused with ZERO writes (the typed conflict
    // arm) before any admission. The arm's `detail` sentence (below) is a
    // diagnostic for logs and debugging — English, possibly with raw IDs;
    // never user-facing copy: clients render the conflict code through
    // locale keys.
    .post("/api/lorebooks/:lorebookId/entries/bulk", zValidator("json", schemas.bulkLoreEntryActionRequestSchema), async (c) => {
      const body = c.req.valid("json");
      const pathBookId = c.req.param("lorebookId");
      if (body.lorebookId !== pathBookId) {
        return c.json({
          status: "conflict",
          conflict: "scope",
          detail: `Request body names lorebook '${body.lorebookId}', but the route scope is lorebook '${pathBookId}'.`,
        });
      }
      return c.json(await runtime.bulkMutateLoreEntries(pathBookId, body));
    })
    .patch("/api/lorebooks/:lorebookId/entries/reorder", zValidator("json", schemas.reorderLoreEntriesSchema), async (c) => {
      const body = c.req.valid("json");
      return c.json(await runtime.reorderLoreEntries(c.req.param("lorebookId"), body.updates));
    })
    .patch("/api/lorebooks/:lorebookId/entries/:entryId", zValidator("json", schemas.updateLoreEntrySchema), async (c) => {
      const body = c.req.valid("json");
      return c.json(await runtime.updateLoreEntry(c.req.param("lorebookId"), c.req.param("entryId"), body));
    })
    .delete("/api/lorebooks/:lorebookId/entries/:entryId", async (c) => {
      await runtime.deleteLoreEntry(c.req.param("lorebookId"), c.req.param("entryId"));
      return c.json({ ok: true });
    })
    .post("/api/lorebooks/:lorebookId/import", zValidator("json", schemas.importLorebookSchema), async (c) => {
      const body = c.req.valid("json");
      const lorebookIdParam = c.req.param("lorebookId");
      const lorebookId = lorebookIdParam === "new" ? null : lorebookIdParam;
      return c.json(await runtime.importLorebook(lorebookId, { format: body.format, data: body.data, mode: body.mode, scopeType: body.scopeType, characterId: body.characterId, personaId: body.personaId, chatId: body.chatId, fallbackName: body.fallbackName, enabled: body.enabled }), 201);
    })
    // ── Links ───────────────────────────────────────────────────────────
    .get("/api/lorebooks/:lorebookId/links", async (c) => {
      return c.json(await runtime.getLorebookLinks(c.req.param("lorebookId")));
    })
    .put("/api/lorebooks/:lorebookId/links", zValidator("json", schemas.setLorebookLinksSchema), async (c) => {
      const body = c.req.valid("json");
      return c.json(await runtime.setLorebookLinks(c.req.param("lorebookId"), body.links));
    })
    // ── Duplicate & export ──────────────────────────────────────────────
    .post("/api/lorebooks/:lorebookId/duplicate", zValidator("json", schemas.duplicateLorebookSchema), async (c) => {
      const body = c.req.valid("json");
      return c.json(await runtime.duplicateLorebook(c.req.param("lorebookId"), body), 201);
    })
    .get("/api/lorebooks/:lorebookId/export", async (c) => {
      const result = await runtime.exportLorebook(c.req.param("lorebookId"));
      const name = result.data.name ?? "lorebook";
      return c.json(result, 200, {
        "Content-Disposition": `attachment; filename="${String(name).replace(/[^a-zA-Z0-9_-]/g, '_')}.json"`,
      });
    })
  ;
}
