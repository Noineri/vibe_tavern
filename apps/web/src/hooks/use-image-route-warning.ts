import { useEffect, useRef, useState } from 'react';
import { promptVisibleAttachments } from '@vibe-tavern/domain';
import type { Attachment, ImageRoute } from '@vibe-tavern/domain';
import { useBootstrapStore } from '../stores/api-actions/bootstrap-actions.js';

/** Surface-agnostic advisory only. The caller's key owns invalidation for what
 * the caller knows (chat, profile, model, legacy vision model); the hook adds
 * the persisted global image-description setting (NI-35) — a save, an adoption,
 * a mode change or a clear rechecks exactly like a primary-model change,
 * value-keyed so an unrelated uiSettings patch never refetches. Callback
 * identity never starts requests. No polling, and no INCLUDED, UNCAPTIONED
 * image or video means no request: an attachment excluded from the prompt and
 * an image that already carries a usable description never warn (nothing
 * actionable for the user to do). */
export function useImageRouteWarning(
  attachments: readonly Attachment[],
  routeKey: string,
  fetchRoute: () => Promise<ImageRoute>,
): boolean {
  // The domain's ONE prompt-visibility rule (filter + image-gen prompt
  // fallback, IG-18/IG-CF9) decides "included"; a non-blank description means
  // the image already rides as text — both derived here, not per caller.
  const hasActionableImage = promptVisibleAttachments([...attachments]).some(
    (attachment) => (attachment.type === 'image' || attachment.type === 'video') && !attachment.description?.trim(),
  );
  // The canonical store is BootstrapData.uiSettings (never a device-local
  // copy). JSON is the value key: identical content in a fresh record (every
  // PATCH response re-deserializes the whole uiSettings) must not refetch.
  const descriptionSetting = useBootstrapStore((state) => state.data?.uiSettings.imageDescriptionSetting ?? null);
  const descriptionSettingKey = JSON.stringify(descriptionSetting);
  const fetchRef = useRef(fetchRoute);
  fetchRef.current = fetchRoute;
  const [result, setResult] = useState<{ key: string; warn: boolean } | null>(null);
  useEffect(() => {
    let active = true;
    setResult(null);
    if (!hasActionableImage) return;
    const fetchCurrentRoute = fetchRef.current;
    void (async () => {
      try {
        const route = await fetchCurrentRoute();
        if (active) setResult({ key: routeKey, warn: route === 'none' });
      } catch {
        // Unknown/loading never warns; the send's server gate is authoritative.
        if (active) setResult(null);
      }
    })();
    return () => { active = false; };
  }, [hasActionableImage, routeKey, descriptionSettingKey]);
  // Hide the old key immediately, before the new effect starts its request.
  return hasActionableImage && result?.key === routeKey && result.warn;
}
