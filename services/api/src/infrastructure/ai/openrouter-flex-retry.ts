import { AsyncLocalStorage } from "node:async_hooks";
import type { ProviderFetch } from "../../domain/providers/provider-fetch-factory.js";

const requestLifetime = new AsyncLocalStorage<{ request: Request; server: Bun.Server<undefined> }>();

export function withRequestLifetime<T>(request: Request, server: Bun.Server<undefined>, run: () => T): T {
  return requestLifetime.run({ request, server }, run);
}

export function extendFlexRequestLifetime(): void {
  const context = requestLifetime.getStore();
  if (context) context.server.timeout(context.request, 0);
}

const FLEX_BUDGET_MS = 600_000;

export interface FlexRetryDependencies {
  now: () => number;
  wallNow: () => number;
  random: () => number;
  setTimer: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
}

const defaults: FlexRetryDependencies = {
  now: () => performance.now(),
  wallNow: () => Date.now(),
  random: () => Math.random(),
  setTimer: (callback, delay) => setTimeout(callback, delay),
  clearTimer: (timer) => clearTimeout(timer),
};

function retryAfterMs(value: string | null, wallNow: number): number | undefined {
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value.trim())) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - wallNow) : undefined;
}

/** A single owner retries only documented pre-generation capacity responses. */
export async function fetchOpenRouterFlex(
  transport: ProviderFetch, url: string, init: RequestInit, dependencies: FlexRetryDependencies = defaults,
): Promise<Response> {
  const deadline = dependencies.now() + FLEX_BUDGET_MS;
  const controller = new AbortController();
  const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
  const deadlineTimer = dependencies.setTimer(() => controller.abort(new DOMException("Flex deadline exceeded", "TimeoutError")), FLEX_BUDGET_MS);
  let attempt = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const remaining = deadline - dependencies.now();
      if (remaining <= 0) throw new DOMException("Flex deadline exceeded", "TimeoutError");
      const response = await transport(url, { ...init, signal });
      // https://openrouter.ai/docs/api-reference/errors: 503 is the documented
      // pre-generation capacity refusal; 429 is rate limiting, not capacity.
      if (response.status !== 503) return response;
      const retryAfter = retryAfterMs(response.headers.get("retry-after"), dependencies.wallNow());
      const backoff = Math.min(30_000, 1000 * 2 ** Math.min(attempt++, 5));
      const delay = Math.min(Math.max(retryAfter ?? 0, backoff * (0.5 + dependencies.random() * 0.5)), Math.max(0, deadline - dependencies.now()));
      await response.body?.cancel();
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) { reject(signal.reason); return; }
        const timer = dependencies.setTimer(() => { signal.removeEventListener("abort", abort); resolve(); }, delay);
        const abort = () => { dependencies.clearTimer(timer); reject(signal.reason); };
        signal.addEventListener("abort", abort, { once: true });
      });
    }
  } finally {
    dependencies.clearTimer(deadlineTimer);
  }
}
