type End = { kind: "complete" } | { kind: "failed"; error: unknown };

/** Bound bytes between the helper socket and the SDK reader. On link failure, deliver
 * already accepted bytes first so the caller can persist the partial response. */
export function createHelperStreamChannel(options: {
  signal?: AbortSignal | null;
  maxBytes: number;
  overflowError: () => Error;
  subscribe: (push: (chunk: Uint8Array) => void, end: (result: End) => void) => () => void;
}): ReadableStream<Uint8Array> {
  let pull: (() => void) | undefined;
  let cancel: (() => void) | undefined;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const { signal, maxBytes, subscribe } = options;
      const queue: Uint8Array[] = [];
      let buffered = 0;
      let waiting = false;
      let terminal: End | undefined;
      let cancelRequested = false;
      let stop: (() => void) | undefined;
      const stopSource = () => {
        if (cancelRequested) return;
        cancelRequested = true;
        stop?.();
      };
      const drain = () => {
        if (!waiting) return;
        const chunk = queue.shift();
        if (chunk !== undefined) {
          buffered -= chunk.byteLength;
          waiting = false;
          controller.enqueue(chunk);
        } else if (terminal) {
          waiting = false;
          if (terminal.kind === "complete") controller.close();
          else controller.error(terminal.error);
        }
      };
      const end = (result: End) => {
        if (terminal) return;
        terminal = result;
        signal?.removeEventListener("abort", abort);
        drain();
      };
      const abort = () => {
        queue.length = 0;
        buffered = 0;
        end({ kind: "failed", error: signal?.reason });
        stopSource();
      };
      pull = () => { waiting = true; drain(); };
      cancel = () => {
        queue.length = 0;
        waiting = false;
        if (terminal) return;
        end({ kind: "complete" });
        stopSource();
      };
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      try {
        stop = subscribe((chunk) => {
          if (terminal) return;
          if (buffered + chunk.byteLength > maxBytes) {
            end({ kind: "failed", error: options.overflowError() });
            stopSource();
            return;
          }
          queue.push(chunk);
          buffered += chunk.byteLength;
          drain();
        }, end);
        if (cancelRequested) stop();
      } catch (error) {
        end({ kind: "failed", error });
      }
    },
    pull() { pull?.(); },
    cancel() { cancel?.(); },
  }, { highWaterMark: 0 });
}
