/**
 * The send-gate toast derivation (hooks/chat-gate-failure-toast.ts): each typed gate failure shows its own
 * title, description and fix-it action. The raise itself (sonner) is exercised through the controller
 * (use-chat-controller.test.ts, vision path); here the derivation is pure and the action hits the real modal
 * store, reset after every test.
 *
 * Testing L1: (1) paths — relative specifiers only; (2) restores — the modal store fields this file writes are
 * reset in afterEach, no other global is touched; (3) determinism — synchronous calls only; (4) platform — no
 * path, OS or order assumptions; (5) shared pool — apps/web worker, no mock.module, no registry resets;
 * (6) stable state — the store is read right after the synchronous click; (7) setup cost — none.
 */
import { describe, test, expect, afterEach } from "bun:test";
import type { TFunc } from "../i18n/locale-helpers.js";
import { useDomEnv } from "../../test/dom-env.js";
import { gateFailureToast } from "./chat-gate-failure-toast.js";

useDomEnv();

const { useModalStore } = await import("../stores/modal-store.js");

/** Raw-key stand-in for the real translator: returns the key, as the untranslated test mode does. */
const t = ((key: string) => key) as TFunc;

const MODAL_FIELDS = { isSettingsOpen: false, settingsSection: null, isProviderModalOpen: false } as const;

describe("gateFailureToast", () => {
  afterEach(() => {
    useModalStore.setState({ ...MODAL_FIELDS });
  });

  test("vision_not_supported: the toast points at Settings → Images, where the description model is chosen", () => {
    const toast = gateFailureToast("vision_not_supported", t);

    expect(toast.title).toBe("vision_not_supported");
    expect(toast.description).toBe("vision_not_supported_desc");
    expect(toast.action.label).toBe("open_images_settings");
    expect(useModalStore.getState().isSettingsOpen).toBe(false);

    toast.action.onClick();

    expect(useModalStore.getState().isSettingsOpen).toBe(true);
    expect(useModalStore.getState().settingsSection).toBe("images");
    expect(useModalStore.getState().isProviderModalOpen).toBe(false);
  });

  test("voice_transcribe_unavailable: the toast still opens the provider settings", () => {
    const toast = gateFailureToast("voice_transcribe_unavailable", t);

    expect(toast.title).toBe("voice_transcribe_unavailable");
    expect(toast.description).toBe("voice_transcribe_unavailable_desc");
    expect(toast.action.label).toBe("open_provider_settings");

    toast.action.onClick();

    expect(useModalStore.getState().isProviderModalOpen).toBe(true);
    expect(useModalStore.getState().isSettingsOpen).toBe(false);
  });
});
