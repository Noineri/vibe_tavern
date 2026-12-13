/**
 * The restore-return mark (RV-12, the supervisor's S-4 observation): after a
 * staged restore the reload lands on the main screen, and the recorded
 * outcome was seen only after Settings → Data was opened again. The staging
 * sets a sessionStorage mark (the navigation-persistence mechanism —
 * sessionStorage survives the reload in the same tab, a fresh start opens
 * clean); the boot consume opens the settings window directly on Data, and
 * the mark is CONSUMED once — a later reload without a staging opens nothing.
 *
 * The real sessionStorage (dom-env provides the web storage globals); the
 * modal store restored per test and after the file. No React: the consume is
 * exactly the plain call main.tsx makes before mounting.
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useDomEnv } from "../../../../test/dom-env.js";

useDomEnv({ failOnNetwork: true });

const { consumeRestoreReturnToData, markRestoreReturn, RESTORE_RETURN_KEY } = await import("./restore-return-mark.js");
const { useModalStore } = await import("../../../stores/modal-store.js");
const { SETTINGS_SECTION } = await import("../../../lib/settings-section-registry.js");

const initialStore = useModalStore.getState();

beforeEach(() => {
  useModalStore.setState(initialStore, true);
  window.sessionStorage.clear();
});

afterEach(() => {
  useModalStore.setState(initialStore, true);
  window.sessionStorage.clear();
});

afterAll(() => {
  useModalStore.setState(initialStore, true);
});

describe("consumeRestoreReturnToData — the boot consume (RV-12)", () => {
  test("with the mark the settings window opens on Data after the reload", () => {
    markRestoreReturn();
    expect(window.sessionStorage.getItem(RESTORE_RETURN_KEY)).not.toBeNull();
    expect(consumeRestoreReturnToData()).toBe(true);
    expect(useModalStore.getState().isSettingsOpen).toBe(true);
    expect(useModalStore.getState().settingsSection).toBe(SETTINGS_SECTION.data);
    expect(useModalStore.getState().settingsOpenRequest).toBe(initialStore.settingsOpenRequest + 1);
  });

  test("without the mark nothing opens", () => {
    expect(consumeRestoreReturnToData()).toBe(false);
    expect(useModalStore.getState().isSettingsOpen).toBe(false);
    expect(useModalStore.getState().settingsSection).toBeNull();
  });

  test("the mark is consumed once: a second boot opens nothing", () => {
    markRestoreReturn();
    expect(consumeRestoreReturnToData()).toBe(true);
    expect(useModalStore.getState().isSettingsOpen).toBe(true);
    // The consume removed the mark: the next boot (a later reload without a
    // staging) opens nothing.
    useModalStore.setState(initialStore, true);
    expect(consumeRestoreReturnToData()).toBe(false);
    expect(useModalStore.getState().isSettingsOpen).toBe(false);
    expect(window.sessionStorage.getItem(RESTORE_RETURN_KEY)).toBeNull();
  });
});
