import { useCallback, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { AgentThreadOwner } from "@vibe-tavern/domain";
import { agentOwnerKey, type AgentHostDescriptor } from "../../../lib/agent-host-registry.js";

const noSubscription = () => () => {};
const noRevision = () => 0;

/** One owner/mount/request lifetime for actual session reads and changes.
 * A completion may bind only while that exact operation still owns the shell;
 * a same-owner remount is NOT authority for the disposed request. */
export function useAgentSessionAuthority(host: AgentHostDescriptor, owner: AgentThreadOwner) {
  const ownerKey = agentOwnerKey(owner);
  const lifecycle = host.sessionLifecycle;
  const getRevision = lifecycle?.ownership.getSnapshot ?? noRevision;
  const revision = useSyncExternalStore(lifecycle?.ownership.subscribe ?? noSubscription, getRevision, noRevision);
  const lifetime = useMemo(() => ({ active: false, sequence: 0, owner }), [ownerKey, lifecycle, revision]);
  useLayoutEffect(() => {
    lifetime.active = true;
    lifecycle?.onOwner(lifetime.owner);
    return () => { lifetime.active = false; };
  }, [lifetime, lifecycle]);
  return useCallback(() => {
    const sequence = ++lifetime.sequence;
    return (threadId?: string | null): boolean => {
      if (!lifetime.active || lifetime.sequence !== sequence || getRevision() !== revision) return false;
      if (threadId !== undefined) lifecycle?.onResolved(lifetime.owner, threadId);
      return true;
    };
  }, [lifetime, lifecycle, getRevision, revision]);
}
