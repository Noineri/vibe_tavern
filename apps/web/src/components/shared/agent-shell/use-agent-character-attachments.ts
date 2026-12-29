/**
 * Per-thread pending `@` character file attachments for hosts configured with
 * `characterAttachmentMode: "file"` (sidechat). Kept strictly in memory so
 * picking a character never writes a persistent `contextLinks` row.
 */

import { useCallback, useMemo, useRef, useState } from "react";
import { characterSnapshotFileName } from "@vibe-tavern/domain";
import { randomUUID } from "../../../lib/uuid.js";
import type { MentionAutocompleteItem } from "../mention-autocomplete-query.js";

export interface PendingCharacterAttachment {
  readonly key: string;
  readonly characterId: string;
  readonly label: string;
  readonly fileName: string;
}

export interface CharacterAttachmentSubmitBatch {
  readonly scopeKey: string;
  readonly submitId: string;
  readonly items: readonly PendingCharacterAttachment[];
}

export interface AgentCharacterAttachmentsController {
  readonly pendingCharacters: readonly PendingCharacterAttachment[];
  readonly addCharacter: (item: MentionAutocompleteItem) => void;
  readonly removeCharacter: (key: string) => void;
  readonly beginSubmit: () => CharacterAttachmentSubmitBatch | null;
  readonly consumeActiveSubmit: () => void;
  readonly releaseSubmit: (batch: CharacterAttachmentSubmitBatch) => void;
  readonly resolveFileName: (characterId: string) => string;
}

function makeScopeKey(ownerKey: string, threadId: string | null): string | null {
  return threadId === null ? null : `${ownerKey}\n${threadId}`;
}

export function useAgentCharacterAttachments(
  ownerKey: string,
  threadId: string | null,
  catalog: readonly MentionAutocompleteItem[],
): AgentCharacterAttachmentsController {
  const scopeKey = makeScopeKey(ownerKey, threadId);
  const [pendingByScope, setPendingByScope] = useState<Readonly<Record<string, readonly PendingCharacterAttachment[]>>>({});
  const [inFlightByKey, setInFlightByKey] = useState<Readonly<Record<string, string>>>({});
  const activeBatchRef = useRef<CharacterAttachmentSubmitBatch | null>(null);
  const pendingByScopeRef = useRef(pendingByScope);
  pendingByScopeRef.current = pendingByScope;
  const inFlightByKeyRef = useRef(inFlightByKey);
  inFlightByKeyRef.current = inFlightByKey;

  const catalogById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of catalog) {
      if (item.targetType === "character") map.set(item.id, item.label);
    }
    return map;
  }, [catalog]);

  const rawPending = scopeKey !== null ? pendingByScope[scopeKey] ?? [] : [];
  const pendingCharacters = useMemo<PendingCharacterAttachment[]>(() => {
    const out: PendingCharacterAttachment[] = [];
    for (const entry of rawPending) {
      if (inFlightByKey[entry.key] !== undefined) continue;
      const label = catalogById.get(entry.characterId) ?? entry.label;
      out.push({ ...entry, label, fileName: characterSnapshotFileName(label) });
    }
    return out;
  }, [rawPending, inFlightByKey, catalogById]);

  const resolveFileName = useCallback(
    (characterId: string): string => {
      const fromCatalog = catalogById.get(characterId);
      if (fromCatalog !== undefined) return characterSnapshotFileName(fromCatalog);
      for (const items of Object.values(pendingByScopeRef.current)) {
        const match = items.find((item) => item.characterId === characterId);
        if (match !== undefined) return characterSnapshotFileName(match.label);
      }
      return characterSnapshotFileName(characterId);
    },
    [catalogById],
  );

  const addCharacter = useCallback(
    (item: MentionAutocompleteItem) => {
      if (scopeKey === null) return;
      setPendingByScope((current) => {
        const list = current[scopeKey] ?? [];
        const inFlight = inFlightByKeyRef.current;
        if (list.some((entry) => inFlight[entry.key] === undefined && entry.characterId === item.id)) {
          return current;
        }
        const next: PendingCharacterAttachment = {
          key: randomUUID(),
          characterId: item.id,
          label: item.label,
          fileName: characterSnapshotFileName(item.label),
        };
        const updated = { ...current, [scopeKey]: [...list, next] };
        pendingByScopeRef.current = updated;
        return updated;
      });
    },
    [scopeKey],
  );

  const removeCharacter = useCallback(
    (key: string) => {
      if (scopeKey === null) return;
      setPendingByScope((current) => {
        const list = current[scopeKey];
        if (!list) return current;
        const next = list.filter((entry) => entry.key !== key);
        if (next.length === list.length) return current;
        const updated = { ...current };
        if (next.length === 0) delete updated[scopeKey];
        else updated[scopeKey] = next;
        pendingByScopeRef.current = updated;
        return updated;
      });
    },
    [scopeKey],
  );

  const beginSubmit = useCallback((): CharacterAttachmentSubmitBatch | null => {
    if (scopeKey === null) return null;
    const list = pendingByScopeRef.current[scopeKey] ?? [];
    const inFlight = inFlightByKeyRef.current;
    const items = list.filter((entry) => inFlight[entry.key] === undefined);
    if (items.length === 0) return null;
    const submitId = randomUUID();
    const nextInFlight = { ...inFlight };
    for (const item of items) nextInFlight[item.key] = submitId;
    inFlightByKeyRef.current = nextInFlight;
    setInFlightByKey(nextInFlight);
    const batch: CharacterAttachmentSubmitBatch = { scopeKey, submitId, items };
    activeBatchRef.current = batch;
    return batch;
  }, [scopeKey]);

  const consumeActiveSubmit = useCallback(() => {
    const batch = activeBatchRef.current;
    if (batch === null) return;
    activeBatchRef.current = null;
    const consumedKeys = new Set(batch.items.map((item) => item.key));
    setPendingByScope((current) => {
      const list = current[batch.scopeKey];
      if (!list) return current;
      const next = list.filter((entry) => !consumedKeys.has(entry.key));
      if (next.length === list.length) return current;
      const updated = { ...current };
      if (next.length === 0) delete updated[batch.scopeKey];
      else updated[batch.scopeKey] = next;
      pendingByScopeRef.current = updated;
      return updated;
    });
    setInFlightByKey((current) => {
      let changed = false;
      const next = { ...current };
      for (const item of batch.items) {
        if (next[item.key] === batch.submitId) {
          delete next[item.key];
          changed = true;
        }
      }
      if (!changed) return current;
      inFlightByKeyRef.current = next;
      return next;
    });
  }, []);

  const releaseSubmit = useCallback((batch: CharacterAttachmentSubmitBatch) => {
    if (activeBatchRef.current?.submitId === batch.submitId) {
      activeBatchRef.current = null;
    }
    const releasedKeys = new Set(batch.items.map((item) => item.key));
    setInFlightByKey((current) => {
      let changed = false;
      const next = { ...current };
      for (const item of batch.items) {
        if (next[item.key] === batch.submitId) {
          delete next[item.key];
          changed = true;
        }
      }
      if (!changed) return current;
      inFlightByKeyRef.current = next;
      return next;
    });
    // If the user re-picked the same character while an earlier send was in
    // flight and that earlier send failed before saving, keep one chip per ID.
    setPendingByScope((current) => {
      const list = current[batch.scopeKey];
      if (!list) return current;
      const seenActive = new Set<string>();
      const next: PendingCharacterAttachment[] = [];
      for (let i = list.length - 1; i >= 0; i--) {
        const entry = list[i]!;
        const inFlight = inFlightByKeyRef.current[entry.key] !== undefined && !releasedKeys.has(entry.key);
        if (!inFlight) {
          if (seenActive.has(entry.characterId)) continue;
          seenActive.add(entry.characterId);
        }
        next.push(entry);
      }
      if (next.length === list.length) return current;
      next.reverse();
      const updated = { ...current, [batch.scopeKey]: next };
      pendingByScopeRef.current = updated;
      return updated;
    });
  }, []);

  return {
    pendingCharacters,
    addCharacter,
    removeCharacter,
    beginSubmit,
    consumeActiveSubmit,
    releaseSubmit,
    resolveFileName,
  };
}
