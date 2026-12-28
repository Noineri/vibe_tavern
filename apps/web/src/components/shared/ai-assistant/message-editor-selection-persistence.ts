import { patchUiSettingsAction, recordMessageEditorSelectionChange } from "../../../stores/api-actions/bootstrap-actions.js";

interface MessageEditorSelection {
  providerId: string;
  modelName: string;
}

let latestSelection: MessageEditorSelection | null = null;
let saveTail: Promise<void> = Promise.resolve();

/** A pending or failed selection remains available when the editor reopens. */
export function getPendingMessageEditorSelection(): MessageEditorSelection | null {
  return latestSelection;
}

/** Serialize writes so an earlier provider-only choice cannot land last. */
export function saveMessageEditorSelection(providerId: string, modelName: string, reportFailure: () => void): void {
  const selection = { providerId, modelName };
  latestSelection = selection;
  recordMessageEditorSelectionChange();
  const operation = saveTail.then(async () => {
    await patchUiSettingsAction({
      messageEditorProviderId: providerId || null,
      messageEditorModelName: modelName || null,
    });
    if (latestSelection === selection) latestSelection = null;
  });
  saveTail = operation.then(() => undefined, () => undefined);
  void operation.catch(() => {
    if (latestSelection === selection) reportFailure();
  });
}
