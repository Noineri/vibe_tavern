/**
 * ORR-108 — the page says why a warm is unavailable or was not sent. Rendered directly at the
 * ChatQuotaWarmNow boundary (the exact component both Quota hosts mount, chat-quota-details.tsx):
 * each `unavailable` reason renders its own sentence in EN and RU and keeps the button disabled,
 * each not-sent reason replaces the plain line, a not-sent result without a reason keeps the
 * plain sentence, and a record that names no warm state renders no line at all (the button stays
 * disabled while the quota record has not arrived). The render path touches no network and no
 * timers: the state is the component's whole input. The reason→key tables below are the test's
 * own pins of the mapping (the EN expectation composes the locale table's identity echo, the RU
 * one composes the real locale templates — the code repository stays Cyrillic-free outside the
 * locale file).
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { ChatOpenRouterManualWarmIntent, ChatOpenRouterManualWarmNotSentReason, ChatOpenRouterManualWarmState, ChatOpenRouterManualWarmUnavailableReason } from "@vibe-tavern/api-contracts";
import { useDomEnv } from "../../../test/dom-env.js";
import { installI18nContextSeam } from "../../../test/i18n-context-seam.js";

useDomEnv();
installI18nContextSeam({});

const { cleanup, render } = await import("@testing-library/react");
const { ChatQuotaWarmNow } = await import("./chat-quota-warm-now.js");
const { LocaleProvider } = await import("../../i18n/context.js");
const { i18next, initI18n, RESOURCES } = await import("../../i18n/i18n.js");

const originalLanguage = i18next.language;

const scope = { chatId: "chat-1", branchId: "b1", providerProfileId: "p", model: "model", route: "anthropic" };
const intent: ChatOpenRouterManualWarmIntent = { actionId: "123e4567-e89b-42d3-a456-426614174000", requestId: "m1", branchId: "b1", profileId: "p", model: "model", route: "anthropic" };

const UNAVAILABLE_KEYS: Readonly<Record<ChatOpenRouterManualWarmUnavailableReason, string>> = {
  "non-rp-chat": "quota_chat_warm_unavailable_non_rp",
  "no-profile": "quota_chat_warm_unavailable_no_profile",
  "no-character": "quota_chat_warm_unavailable_no_character",
  "unsupported-profile": "quota_chat_warm_unavailable_unsupported_profile",
};
const NOT_SENT_KEYS: Readonly<Record<ChatOpenRouterManualWarmNotSentReason, string>> = {
  "image-not-described": "quota_chat_warm_not_sent_image",
  "voice-not-transcribed": "quota_chat_warm_not_sent_voice",
  "unsupported-request": "quota_chat_warm_not_sent_request",
};

const unavailable = (reason: ChatOpenRouterManualWarmUnavailableReason): ChatOpenRouterManualWarmState => ({ status: "unavailable", reason });
const readyNotSent = (notSentReason?: ChatOpenRouterManualWarmNotSentReason): ChatOpenRouterManualWarmState =>
  ({ status: "ready", intent, lastResult: { outcome: "not-sent", costUsd: null, cachedTokens: null, ...(notSentReason ? { notSentReason } : {}) } });

/** The EN renders run provider-less: the seam's identity echo pins the keys themselves. */
function renderNow(state?: ChatOpenRouterManualWarmState) {
  return render(<ChatQuotaWarmNow scope={scope} state={state} />);
}

/** The RU renders mount the real provider over a settled real i18next (restored in afterAll —
 *  the R13 rule); awaiting the init keeps the first RU render from racing the language load. */
async function renderNowRu(state?: ChatOpenRouterManualWarmState) {
  await initI18n("ru");
  await i18next.changeLanguage("ru");
  return render(<LocaleProvider initialLocale="ru"><ChatQuotaWarmNow scope={scope} state={state} /></LocaleProvider>);
}

/** The block's only button in a non-waiting state is the Warm-now one (the RU renders give it the
 *  RU accessible name, so the query stays on the role). */
function warmButton(view: ReturnType<typeof render>) {
  return view.getByRole("button");
}

beforeEach(cleanup);
afterAll(async () => {
  cleanup();
  if (i18next.isInitialized) await i18next.changeLanguage(originalLanguage || "en");
});

describe("ChatQuotaWarmNow reasons (ORR-108)", () => {
  test.each(Object.entries(UNAVAILABLE_KEYS) as [ChatOpenRouterManualWarmUnavailableReason, string][])(
    "the EN unavailable sentence renders for %s and the button stays disabled",
    (reason, key) => {
      const view = renderNow(unavailable(reason));
      expect(view.getByText(key)).toBeTruthy();
      expect(warmButton(view).hasAttribute("disabled")).toBe(true);
      expect(view.queryByRole("status")).toBeTruthy();
    });

  test.each(Object.entries(UNAVAILABLE_KEYS) as [ChatOpenRouterManualWarmUnavailableReason, string][])(
    "the RU unavailable sentence renders for %s and the button stays disabled",
    async (reason, key) => {
      const view = await renderNowRu(unavailable(reason));
      expect(view.getByText(RESOURCES.ru.translation[key as keyof typeof RESOURCES.ru.translation])).toBeTruthy();
      expect(warmButton(view).hasAttribute("disabled")).toBe(true);
    });

  test.each(Object.entries(NOT_SENT_KEYS) as [ChatOpenRouterManualWarmNotSentReason, string][])(
    "the EN not-sent sentence renders for %s instead of the plain line",
    (notSentReason, key) => {
      const view = renderNow(readyNotSent(notSentReason));
      expect(view.getByText(key)).toBeTruthy();
      expect(view.queryByText("quota_chat_warm_now_not_sent")).toBeNull();
      // A not-sent request carries no statistics lines, as before.
      expect(view.queryByText(/^Reported warming charge:/)).toBeNull();
      expect(view.queryByText(/^Cached tokens:/)).toBeNull();
    });

  test.each(Object.entries(NOT_SENT_KEYS) as [ChatOpenRouterManualWarmNotSentReason, string][])(
    "the RU not-sent sentence renders for %s",
    async (notSentReason, key) => {
      const view = await renderNowRu(readyNotSent(notSentReason));
      expect(view.getByText(RESOURCES.ru.translation[key as keyof typeof RESOURCES.ru.translation])).toBeTruthy();
      expect(view.queryByText(RESOURCES.ru.translation.quota_chat_warm_now_not_sent)).toBeNull();
    });

  test("a not-sent result without a reason keeps the plain line", () => {
    const view = renderNow(readyNotSent());
    expect(view.getByText("quota_chat_warm_now_not_sent")).toBeTruthy();
    expect(view.queryByText(/^quota_chat_warm_not_sent_/)).toBeNull();
  });

  test("a record naming no warm state renders no line, and the button stays disabled", () => {
    const view = renderNow(undefined);
    expect(warmButton(view).hasAttribute("disabled")).toBe(true);
    expect(view.queryByRole("status")).toBeNull();
    // The block itself rendered: the paid hint under the button is there.
    expect(view.getByText("quota_chat_warm_now_paid")).toBeTruthy();
  });
});
