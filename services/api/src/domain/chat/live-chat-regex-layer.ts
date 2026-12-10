// ────────────────────────────────────────────────────────────────────────────
// Live-chat regex layer seam (REGEX_EXTENSION_PLAN, RX-5 / RX-8 / RX-10)
// ────────────────────────────────────────────────────────────────────────────
// Extracted from live-chat-orchestrator.ts (file-size ratchet): the regex seam
// is a self-contained concern — its context/hook types, the injected hooks
// bundle, and the apply function live together here.

/** Context passed to every regex-text hook invocation (REGEX_EXTENSION_PLAN, RX-5). */
export interface RegexHookContext {
  chatId: string;
  /** Which hook is firing. */
  hook: "USER_INPUT" | "AI_OUTPUT" | "REASONING";
}

/** Text transformer invoked at one hook point. May be async — the live wiring (RegexHookService) resolves active presets from the DB per fire, so every call site awaits it. */
export type RegexTextHook = (text: string, ctx: RegexHookContext) => string | Promise<string>;

/** The three chat regex layers that can fire. */
export type ChatRegexLayerHook = RegexHookContext["hook"];

/** Regex hooks injected into the live chat path: RegexHookService.createHooks() or a test stub. */
export type ChatRegexHooks = { onUserInput: RegexTextHook; onAiOutput: RegexTextHook; onReasoning: RegexTextHook };

/** RX-8/RX-10 regex seam: runs `text` through the injected hook (persist-mode presets only), or returns it unchanged when none is present. */
export async function applyChatRegexLayer(hooks: ChatRegexHooks | undefined, hook: ChatRegexLayerHook, chatId: string, text: string): Promise<string> {
  if (!hooks) return text;
  if (hook === "REASONING") {
    return await hooks.onReasoning(text, { chatId, hook });
  }
  return hook === "USER_INPUT"
    ? await hooks.onUserInput(text, { chatId, hook })
    : await hooks.onAiOutput(text, { chatId, hook });
}
