/**
 * `useImageRouteWarning` (NETWORK_AND_IMAGE_SETTINGS_PLAN Wave 3 item 11,
 * NI-35): the attach-time advisory mounted by all three composers.
 *
 * Pinned boundary — the hook's own contract, unchanged where it already held:
 *  - fetches once per change of [actionable-image, routeKey, description
 *    setting], never polls;
 *  - a parked stale response for a previous key never shows;
 *  - a failed fetch degrades to no warning (the server send gate stays
 *    authoritative);
 *  - no attachment the send would carry an image for → no request at all:
 *    text-only drafts, prompt-excluded attachments and images that already
 *    carry a usable description never request and never warn;
 *  - a routing-preference change (save/adoption/mode change/clear of the
 *    global image-description setting) rechecks exactly like a primary-model
 *    change, WITHOUT a routeKey change — the preference is value-keyed, so an
 *    unrelated uiSettings patch never refetches.
 *
 * The transport seam is the injected `fetchRoute` callback — no `mock.module`,
 * no global fetch patch; the bootstrap store is the REAL canonical store
 * seeded through the shared wire fixtures and reset between tests.
 */

import { beforeEach, describe, expect, mock, test, afterAll } from "bun:test";
import React from "react";

import { useDomEnv } from "../../test/dom-env.js";

useDomEnv();

const { act, renderHook, waitFor } = await import("@testing-library/react");

import {
  IMAGE_DESCRIPTION_MODE,
  IMAGE_GENERATION_MODES,
  type Attachment,
  type ImageDescriptionSetting,
  type ImageRoute,
} from "@vibe-tavern/domain";
import { wireImageDescriptionSelection, wireUiSettings } from "../../test/wire-fixtures.js";
import { useBootstrapStore } from "../stores/api-actions/bootstrap-actions.js";
import { useImageRouteWarning } from "./use-image-route-warning.js";

// --- Fixtures ---------------------------------------------------------------

function makeImage(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: "image-1",
    assetId: "asset-1",
    type: "image",
    name: "scene.png",
    mimeType: "image/png",
    sizeBytes: 4,
    ...overrides,
  };
}

function makeVideo(): Attachment {
  return { id: "video-1", assetId: "asset-2", type: "video", name: "clip.mp4", mimeType: "video/mp4", sizeBytes: 8 };
}

function makeTextFile(): Attachment {
  return {
    id: "file-1",
    assetId: "asset-3",
    type: "file",
    name: "notes.md",
    mimeType: "text/markdown",
    sizeBytes: 12,
    tokenCount: 101,
  };
}

/** Seed the REAL canonical settings store (BootstrapData.uiSettings) — the one
 *  place the client carries the persisted image-description preference. */
function seedBootstrapSetting(setting: ImageDescriptionSetting): void {
  useBootstrapStore.setState({
    data: {
      initialChatId: null,
      snapshot: null,
      isFirstRun: false,
      allCharacters: [],
      promptPresets: [],
      uiSettings: { ...wireUiSettings(), imageDescriptionSetting: setting },
      agentKindSettings: {},
      isArmServer: false,
    },
  });
}

/** Route answers consumed in order; once the scripted answers run out the last
 *  one repeats (call-count assertions catch any over-fetching, so the tail
 *  default only keeps a stray call from crashing). */
function makeRouteFetch(...answers: ImageRoute[]) {
  const fetchRoute = mock(async (): Promise<ImageRoute> => answers[answers.length - 1] ?? "none");
  for (const answer of answers) fetchRoute.mockImplementationOnce(async () => answer);
  return fetchRoute;
}

beforeEach(() => {
  useBootstrapStore.setState({ data: null });
});

afterAll(() => {
  useBootstrapStore.setState({ data: null });
});

// --- Existing advisory contract (characterization — held before NI-35) ------

describe("useImageRouteWarning — advisory route contract", () => {
  test("warns only while the settled advisory route answers none; a new key hides the old answer", async () => {
    seedBootstrapSetting(null);
    const fetchRoute = makeRouteFetch("none", "describe");
    const { result, rerender } = renderHook(
      ({ key }: { key: string }) => useImageRouteWarning([makeImage()], key, fetchRoute),
      { initialProps: { key: "k1" } },
    );
    expect(result.current).toBe(false);
    await waitFor(() => expect(result.current).toBe(true));

    rerender({ key: "k2" });
    expect(result.current).toBe(false);
    await waitFor(() => expect(fetchRoute).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current).toBe(false));
    expect(fetchRoute).toHaveBeenCalledTimes(2);
  });

  test("a failed fetch never warns — the send's server gate stays authoritative", async () => {
    seedBootstrapSetting(null);
    const fetchRoute = mock(async (): Promise<ImageRoute> => {
      throw new Error("gateway unreachable");
    });
    const { result } = renderHook(() => useImageRouteWarning([makeImage()], "k1", fetchRoute));
    await waitFor(() => expect(fetchRoute).toHaveBeenCalledTimes(1));
    expect(result.current).toBe(false);
  });

  test("a parked stale response for a previous key never shows", async () => {
    seedBootstrapSetting(null);
    const parked = Promise.withResolvers<ImageRoute>();
    const fetchRoute = mock(async (): Promise<ImageRoute> => "describe");
    fetchRoute.mockImplementationOnce(() => parked.promise);
    const { result, rerender } = renderHook(
      ({ key }: { key: string }) => useImageRouteWarning([makeImage()], key, fetchRoute),
      { initialProps: { key: "k1" } },
    );
    await waitFor(() => expect(fetchRoute).toHaveBeenCalledTimes(1));

    rerender({ key: "k2" });
    await waitFor(() => expect(fetchRoute).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current).toBe(false));

    parked.resolve("none");
    await act(async () => {});
    expect(result.current).toBe(false);
  });

  test("a video rides the same advisory as an image", async () => {
    seedBootstrapSetting(null);
    const fetchRoute = makeRouteFetch("none");
    const { result } = renderHook(() => useImageRouteWarning([makeVideo()], "k1", fetchRoute));
    await waitFor(() => expect(result.current).toBe(true));
    expect(fetchRoute).toHaveBeenCalledTimes(1);
  });
});

// --- No request without an actionable image (NI-35) --------------------------

describe("useImageRouteWarning — actionable-attachment gate", () => {
  test("a text-only draft makes no request at all", async () => {
    seedBootstrapSetting(null);
    const fetchRoute = makeRouteFetch("none");
    const { result } = renderHook(() => useImageRouteWarning([makeTextFile()], "k1", fetchRoute));
    await act(async () => {});
    expect(fetchRoute).not.toHaveBeenCalled();
    expect(result.current).toBe(false);
  });

  test("an image excluded from the prompt never requests and never warns", async () => {
    seedBootstrapSetting(null);
    const fetchRoute = makeRouteFetch("none");
    const { result } = renderHook(
      () => useImageRouteWarning([makeImage({ includeInPrompt: false })], "k1", fetchRoute),
    );
    await act(async () => {});
    expect(fetchRoute).not.toHaveBeenCalled();
    expect(result.current).toBe(false);
  });

  test("an image that already carries a usable description never requests and never warns", async () => {
    seedBootstrapSetting(null);
    const fetchRoute = makeRouteFetch("none");
    const { result } = renderHook(
      () => useImageRouteWarning([makeImage({ description: "a sunlit scene" })], "k1", fetchRoute),
    );
    await act(async () => {});
    expect(fetchRoute).not.toHaveBeenCalled();
    expect(result.current).toBe(false);
  });

  test("a blank description is not usable — the image still requests", async () => {
    seedBootstrapSetting(null);
    const fetchRoute = makeRouteFetch("none");
    const { result } = renderHook(
      () => useImageRouteWarning([makeImage({ description: "   " })], "k1", fetchRoute),
    );
    await waitFor(() => expect(result.current).toBe(true));
    expect(fetchRoute).toHaveBeenCalledTimes(1);
  });

  test("an included image-gen slot with a generation prompt is already usable — no request", async () => {
    seedBootstrapSetting(null);
    const fetchRoute = makeRouteFetch("none");
    const slot = makeImage({
      includeInPrompt: true,
      imageGen: { mode: IMAGE_GENERATION_MODES.Free, profileId: "slot-profile", params: {}, prompt: "a generated scene" },
    });
    const { result } = renderHook(() => useImageRouteWarning([slot], "k1", fetchRoute));
    await act(async () => {});
    expect(fetchRoute).not.toHaveBeenCalled();
    expect(result.current).toBe(false);
  });

  test("an image-gen slot is excluded by default (includeInPrompt absent) — no request", async () => {
    seedBootstrapSetting(null);
    const fetchRoute = makeRouteFetch("none");
    const slot = makeImage({
      imageGen: { mode: IMAGE_GENERATION_MODES.Free, profileId: "slot-profile", params: {} },
    });
    const { result } = renderHook(() => useImageRouteWarning([slot], "k1", fetchRoute));
    await act(async () => {});
    expect(fetchRoute).not.toHaveBeenCalled();
    expect(result.current).toBe(false);
  });
});

// --- Routing-preference invalidation (NI-35) ----------------------------------

describe("useImageRouteWarning — routing-preference recheck", () => {
  test("a setting save/adoption/mode-change/clear rechecks without a routeKey change", async () => {
    seedBootstrapSetting(null);
    const fetchRoute = makeRouteFetch("none", "describe", "none", "none");
    const { result } = renderHook(
      () => useImageRouteWarning([makeImage()], "stable-key", fetchRoute),
    );
    await waitFor(() => expect(result.current).toBe(true));
    expect(fetchRoute).toHaveBeenCalledTimes(1);

    // First complete save adopts the global target (legacy sentinel → record).
    seedBootstrapSetting(wireImageDescriptionSelection());
    await waitFor(() => expect(fetchRoute).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current).toBe(false));

    // A mode change alone is an explicit preference change too.
    seedBootstrapSetting(wireImageDescriptionSelection({ mode: IMAGE_DESCRIPTION_MODE.manualOnly }));
    await waitFor(() => expect(fetchRoute).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(result.current).toBe(true));

    // An explicit clear (target: null) rechecks — and never re-enables legacy.
    seedBootstrapSetting(wireImageDescriptionSelection({ target: null }));
    await waitFor(() => expect(fetchRoute).toHaveBeenCalledTimes(4));
    await waitFor(() => expect(result.current).toBe(true));
    expect(fetchRoute).toHaveBeenCalledTimes(4);
  });

  test("an unrelated uiSettings patch does not recheck — the preference is value-keyed", async () => {
    seedBootstrapSetting(wireImageDescriptionSelection());
    const fetchRoute = makeRouteFetch("describe");
    const { result } = renderHook(
      () => useImageRouteWarning([makeImage()], "stable-key", fetchRoute),
    );
    await waitFor(() => expect(fetchRoute).toHaveBeenCalledTimes(1));
    expect(result.current).toBe(false);

    // A theme autosave replaces the whole uiSettings record; the carried
    // setting is deep-equal but a fresh object — the route must not refetch.
    const current = useBootstrapStore.getState().data!;
    useBootstrapStore.setState({
      data: {
        ...current,
        uiSettings: { ...current.uiSettings, theme: "light", imageDescriptionSetting: wireImageDescriptionSelection() },
      },
    });
    await act(async () => {});
    expect(fetchRoute).toHaveBeenCalledTimes(1);
    expect(result.current).toBe(false);
  });
});
