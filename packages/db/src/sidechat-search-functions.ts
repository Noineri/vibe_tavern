import type { Database } from 'bun:sqlite';
import { matchesSidechatSearchQuery, parseSidechatSearchQuery, type ParsedSidechatSearchQuery } from '@vibe-tavern/domain';

export const SIDECHAT_SEARCH_MATCH_FUNCTION = 'sidechat_search_matches';

/** Functions are connection-local: serialized test templates do not carry them. */
export function registerSidechatSearchFunctions(client: Database): void {
  // One bounded query, never source content or a cross-thread result cache.
  let source: string | undefined;
  let parsed: ParsedSidechatSearchQuery | null = null;
  client.function(SIDECHAT_SEARCH_MATCH_FUNCTION, { deterministic: true }, (content: unknown, query: unknown) => {
    if (typeof content !== 'string' || typeof query !== 'string') return 0;
    if (source !== query) {
      const result = parseSidechatSearchQuery(query);
      source = result.ok ? query : undefined;
      parsed = result.ok ? result.query : null;
    }
    return parsed !== null && matchesSidechatSearchQuery(content, parsed) ? 1 : 0;
  });
}
