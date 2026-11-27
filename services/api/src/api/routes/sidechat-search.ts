import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { sidechatSearchQuerySchema, type SidechatSearchStaleError } from "@vibe-tavern/api-contracts";
import { internal, isDomainError } from "../../shared/errors.js";
import type { SidechatSearchRuntimeApi } from "../contract/sidechat-search-api.js";

// Mobile auth consumes this transport credential before validation. Derive all
// business fields/bounds from the shared strict schema; never forward the token.
const httpSearchQuerySchema = sidechatSearchQuerySchema
  .extend({ token: z.string().optional() })
  .transform(({ token: _token, ...query }) => query);

/** Inherits the app's origin/mobile-auth boundary; no private middleware path.
 * Only the protocol-owned stale conflict has a flat search-specific envelope.
 * All other failures keep the existing app-wide DomainError/HTTP mapping. */
export function createSidechatSearchRoutes(runtime: SidechatSearchRuntimeApi) {
  return new Hono().get(
    "/api/agent/threads/:threadId/search",
    zValidator("query", httpSearchQuerySchema),
    async (c) => {
      try {
        return c.json(await runtime.agentThreadSearch(c.req.param("threadId"), c.req.valid("query")));
      } catch (error) {
        if (isDomainError(error) && error.kind === "Conflict" && error.details?.code === "SIDECHAT_SEARCH_STALE") {
          const epoch = error.details.historyEpoch;
          if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) {
            throw internal("The sidechat search stale conflict has no valid history epoch.");
          }
          return c.json({ error: error.message, code: error.details.code, historyEpoch: epoch } satisfies SidechatSearchStaleError, 409);
        }
        throw error;
      }
    },
  );
}
