// L1: no filesystem paths; module seam restored afterAll; no global fetch changes;
// a controlled promise determines completion; no platform or worker ordering assumptions;
// assertions inspect settled state; no database or provider setup.
import { afterAll, describe, expect, mock, test } from "bun:test";
import { useDomEnv } from "../../../test/dom-env.js";
import { wireProviderProfile } from "../../../test/wire-fixtures.js";
import type { ProviderModelSettingsRecord } from "../../api/types.js";
import type { FormState } from "./provider-profile-to-form.js";

useDomEnv();

const { act, renderHook, waitFor } = await import("@testing-library/react");
const { useRef, useState } = await import("react");
const realActions = { ...(await import("../../stores/api-actions/provider-actions.js")) };
const pendingOverlay = Promise.withResolvers<ProviderModelSettingsRecord | null>();
const getProviderModelSettingsAction = mock(async () => pendingOverlay.promise);
mock.module("../../stores/api-actions/provider-actions.js", () => ({
  ...realActions,
  getProviderModelSettingsAction,
}));
const { profileToForm } = await import("./provider-profile-to-form.js");
const { useProviderBindingFollow } = await import("./provider-modal-follow.js");

afterAll(() => {
  mock.module("../../stores/api-actions/provider-actions.js", () => realActions);
});

describe("provider model follow", () => {
  test("a pending switch cannot overwrite a return to the displayed model", async () => {
    const profile = wireProviderProfile({ id: "profile", defaultModel: "alpha/shared", bindPerModel: true });
    const favorites = ["alpha/shared", "beta/shared"].map((modelId) => ({
      id: modelId, providerProfileId: "profile", createdAt: "",
      modelId, label: null, contextLength: null, scope: "rp" as const,
    }));
    const { result } = renderHook(() => {
      const [form, setForm] = useState<FormState | null>({ ...profileToForm(profile), editingModelId: "alpha/shared" });
      const latestFormRef = useRef(form);
      useProviderBindingFollow({
        form,
        providerProfiles: [profile],
        favoriteModelsByProfile: { profile: favorites },
        setForm,
        latestFormRef,
      });
      return { form, setForm };
    });
    act(() => result.current.setForm((form) => form ? { ...form, model: "beta/shared" } : form));
    await waitFor(() => expect(getProviderModelSettingsAction).toHaveBeenCalledTimes(1));
    act(() => result.current.setForm((form) => form ? { ...form, model: "alpha/shared" } : form));
    await act(async () => {
      pendingOverlay.resolve({
        id: "overlay", providerProfileId: "profile", modelId: "beta/shared",
        settings: { temperature: 0.123 }, createdAt: "", updatedAt: "",
      });
      await pendingOverlay.promise;
    });
    expect(result.current.form?.model).toBe("alpha/shared");
    expect(result.current.form?.editingModelId).toBe("alpha/shared");
    expect(result.current.form?.temperature).not.toBe(0.123);
  });

  test("an older response cannot overwrite a newer request for the same model", async () => {
    getProviderModelSettingsAction.mockClear();
    const older = Promise.withResolvers<ProviderModelSettingsRecord | null>();
    const newer = Promise.withResolvers<ProviderModelSettingsRecord | null>();
    getProviderModelSettingsAction.mockImplementationOnce(async () => older.promise);
    getProviderModelSettingsAction.mockImplementationOnce(async () => newer.promise);
    const profile = wireProviderProfile({ id: "profile", defaultModel: "alpha/shared", bindPerModel: true });
    const favorites = ["alpha/shared", "beta/shared"].map((modelId) => ({
      id: modelId, providerProfileId: "profile", createdAt: "",
      modelId, label: null, contextLength: null, scope: "rp" as const,
    }));
    const { result } = renderHook(() => {
      const [form, setForm] = useState<FormState | null>({ ...profileToForm(profile), editingModelId: "alpha/shared" });
      const latestFormRef = useRef(form);
      useProviderBindingFollow({ form, providerProfiles: [profile], favoriteModelsByProfile: { profile: favorites }, setForm, latestFormRef });
      return { form, setForm };
    });
    act(() => result.current.setForm((form) => form ? { ...form, model: "beta/shared" } : form));
    await waitFor(() => expect(getProviderModelSettingsAction).toHaveBeenCalledTimes(1));
    act(() => result.current.setForm((form) => form ? { ...form, model: "alpha/shared" } : form));
    act(() => result.current.setForm((form) => form ? { ...form, model: "beta/shared" } : form));
    await waitFor(() => expect(getProviderModelSettingsAction).toHaveBeenCalledTimes(2));
    const row = (temperature: number): ProviderModelSettingsRecord => ({
      id: "overlay", providerProfileId: "profile", modelId: "beta/shared",
      settings: { temperature }, createdAt: "", updatedAt: "",
    });
    await act(async () => { older.resolve(row(0.2)); await older.promise; });
    expect(result.current.form?.temperature).not.toBe(0.2);
    await act(async () => { newer.resolve(row(0.7)); await newer.promise; });
    expect(result.current.form?.temperature).toBe(0.7);
  });

});
