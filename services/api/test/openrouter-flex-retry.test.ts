import { describe, expect, it, jest } from "bun:test";
import { associateFlexEvidence, blocksFlexFallback, extendFlexRequestLifetime, fetchOpenRouterFlex, type FlexRetryDependencies } from "../src/infrastructure/ai/openrouter-flex-retry.js";
import { testFetch } from "./test-fetch-seam.js";
import { createRouteAbortBridge, writeAgentSseEvents } from "../src/api/routes/agent-sse-transport.js";

function clock() {
  let now = 0;
  const timers = new Map<ReturnType<typeof setTimeout>, { at: number; callback: () => void }>();
  const deps: FlexRetryDependencies = {
    now: () => now,
    wallNow: () => now,
    random: () => 0,
    setTimer: (callback, delay) => {
      const id = setTimeout(() => {}, 0);
      clearTimeout(id);
      timers.set(id, { at: now + delay, callback });
      return id;
    },
    clearTimer: (timer) => { timers.delete(timer); },
  };
  return { deps, advance(ms: number) {
    const target = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      now = due[1].at;
      timers.delete(due[0]);
      due[1].callback();
    }
    now = target;
  } };
}

async function flush() { for (let i = 0; i < 10; i++) await Promise.resolve(); }

describe("Bun request timeout", () => {
  it("disables the original request idle timeout without changing the server default", async () => {
    let release!: () => void;
    const parked = new Promise<void>((resolve) => { release = resolve; });
    const server = Bun.serve({
      port: 0,
      idleTimeout: 1,
      async fetch(request, instance) {
        if (new URL(request.url).pathname === "/extended") instance.timeout(request, 0);
        await parked;
        return new Response("finished");
      },
    });
    try {
      const ordinary = fetch(new URL("/ordinary", server.url)).then((response) => response.text()).catch(() => "disconnected");
      const extended = fetch(new URL("/extended", server.url)).then((response) => response.text()).catch(() => "disconnected");
      expect(await ordinary).toBe("disconnected");
      release();
      expect(await extended).toBe("finished");
    } finally { release(); server.stop(true); }
  }, 12000);
});

describe("Flex waiting through the SSE writer", () => {
  it("keeps heartbeats across 255 seconds and Stop interrupts the wait", async () => {
    jest.useFakeTimers();
    const producer = new AbortController();
    const subscriber = new AbortController();
    const bridge = createRouteAbortBridge(subscriber.signal, "test.flex", {});
    const frames: string[] = [];
    let now = 0;
    let calls = 0;
    const dependencies: FlexRetryDependencies = {
      now: () => now, wallNow: () => now, random: () => 0,
      setTimer: (callback, delay) => setTimeout(callback, delay),
      clearTimer: (timer) => clearTimeout(timer),
    };
    const stream = {
      aborted: false,
      onAbort: (_callback: () => void) => {},
      write: async (message: string) => { frames.push(message); },
      writeSSE: async (event: { event: string; data: string }) => { frames.push(event.event); },
    };
    async function* events() {
      try {
        await fetchOpenRouterFlex(testFetch(async () => { calls++; return new Response(null, { status: 503, headers: { "retry-after": "400" } }); }), "https://example.test", { signal: producer.signal }, dependencies);
      } catch { yield { event: "stopped", data: "{}" }; }
    }
    try {
      const finished = writeAgentSseEvents(stream, events(), bridge);
      await flush();
      for (let i = 0; i < 18; i++) { now += 15_000; jest.advanceTimersByTime(15_000); await flush(); }
      expect(frames.filter((frame) => frame === ": ping\n\n")).toHaveLength(18);
      expect(calls).toBe(1);
      producer.abort(); await flush(); await finished;
      expect(frames.at(-1)).toBe("stopped");
      expect(calls).toBe(1);
    } finally { producer.abort(); subscriber.abort(); jest.useRealTimers(); }
  });
});

describe("Flex dispatch evidence", () => {
  it("shares per-dispatch evidence by identity and does nothing without request context", () => {
    expect(() => extendFlexRequestLifetime()).not.toThrow();
    const execution = {};
    const evidence = { outcome: "not-dispatched" as "not-dispatched" | "uncertain" | "capacity" | "accepted" | "refused" | "other-response" };
    associateFlexEvidence(execution, evidence);
    expect(blocksFlexFallback({})).toBe(false);
    for (const outcome of ["uncertain", "capacity", "accepted", "other-response"] as const) {
      evidence.outcome = outcome;
      expect(blocksFlexFallback(execution)).toBe(true);
    }
    evidence.outcome = "refused";
    expect(blocksFlexFallback(execution)).toBe(false);
  });
});

describe("OpenRouter Flex capacity retry", () => {
  it("honors Retry-After seconds and preserves the body", async () => {
    const fake = clock();
    const bodies: unknown[] = [];
    const fetcher = testFetch(async (_url, init) => {
      bodies.push(init?.body);
      return bodies.length === 1 ? new Response(null, { status: 503, headers: { "retry-after": "10" } }) : new Response("ok");
    });
    const result = fetchOpenRouterFlex(fetcher, "https://example.test", { body: "pinned" }, fake.deps);
    await flush();
    fake.advance(9999); await flush(); expect(bodies).toHaveLength(1);
    fake.advance(1); await flush();
    expect((await result).status).toBe(200);
    expect(bodies).toEqual(["pinned", "pinned"]);
  });

  it("honors Retry-After HTTP dates", async () => {
    const fake = clock();
    let calls = 0;
    const result = fetchOpenRouterFlex(testFetch(async () => ++calls === 1
      ? new Response(null, { status: 503, headers: { "retry-after": new Date(12_000).toUTCString() } })
      : new Response("ok")), "https://example.test", {}, fake.deps);
    await flush(); fake.advance(11_999); await flush(); expect(calls).toBe(1);
    fake.advance(1); await flush(); expect((await result).status).toBe(200);
  });

  it("caps a Retry-After wait at the shared 600-second deadline", async () => {
    const fake = clock();
    let calls = 0;
    const result = fetchOpenRouterFlex(testFetch(async () => { calls++; return new Response(null, { status: 503, headers: { "retry-after": "900" } }); }), "https://example.test", {}, fake.deps);
    const outcome = result.then(() => "resolved", () => "rejected");
    await flush(); fake.advance(600_000); await flush();
    expect(await outcome).toBe("rejected"); expect(calls).toBe(1);
  });

  it("aborts an in-flight attempt at the remaining shared deadline", async () => {
    const fake = clock();
    let calls = 0;
    const result = fetchOpenRouterFlex(testFetch(async (_url, init) => {
      calls++;
      if (calls === 1) return new Response(null, { status: 503, headers: { "retry-after": "10" } });
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      });
    }), "https://example.test", {}, fake.deps);
    const outcome = result.then(() => "resolved", () => "rejected");
    await flush(); fake.advance(10_000); await flush(); expect(calls).toBe(2);
    fake.advance(589_999); await flush(); expect(calls).toBe(2);
    fake.advance(1); expect(await outcome).toBe("rejected");
  });

  it("keeps the deadline armed for SSE comments and never resends an accepted response", async () => {
    const fake = clock();
    let calls = 0;
    const upstream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(": ping\n\n")); } });
    const response = await fetchOpenRouterFlex(testFetch(async () => { calls++; return new Response(upstream, { headers: { "content-type": "text/event-stream" } }); }), "https://example.test", {}, fake.deps);
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(": ping\n\n");
    const outcome = reader.read().then(() => "resolved", (error: Error) => error.name);
    fake.advance(600_000); await flush();
    expect(await outcome).toBe("TimeoutError");
    expect(calls).toBe(1);
  });

  it("disarms on a split substantive SSE field and preserves all bytes", async () => {
    const fake = clock();
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const response = await fetchOpenRouterFlex(testFetch(async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { upstream = controller; } }), { headers: { "content-type": "text/event-stream" } })), "https://example.test", {}, fake.deps);
    const reader = response.body!.getReader();
    const encoder = new TextEncoder();
    upstream.enqueue(encoder.encode(": ping\n\nda"));
    const first = await reader.read();
    upstream.enqueue(encoder.encode("ta: hello\n\n"));
    const second = await reader.read();
    fake.advance(600_000);
    upstream.enqueue(encoder.encode("data: later\n\n")); upstream.close();
    const third = await reader.read();
    expect((await reader.read()).done).toBe(true);
    expect(new TextDecoder().decode(first.value) + new TextDecoder().decode(second.value) + new TextDecoder().decode(third.value)).toBe(": ping\n\ndata: hello\n\ndata: later\n\n");
  });

  it("disarms only once a JSON body completes", async () => {
    const fake = clock();
    let upstream!: ReadableStreamDefaultController<Uint8Array>;
    const response = await fetchOpenRouterFlex(testFetch(async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { upstream = controller; } }), { headers: { "content-type": "application/json" } })), "https://example.test", {}, fake.deps);
    const reader = response.body!.getReader();
    upstream.enqueue(new TextEncoder().encode('{"ok":'));
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('{"ok":');
    upstream.enqueue(new TextEncoder().encode("true}")); upstream.close();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("true}");
    expect((await reader.read()).done).toBe(true);
    fake.advance(600_000);
    const immediate = await fetchOpenRouterFlex(testFetch(async () => Response.json({ ok: true })), "https://example.test", {}, fake.deps);
    expect(await immediate.json()).toEqual({ ok: true });
  });

  it("aborts a stalled accepted JSON body without resending", async () => {
    const fake = clock();
    let calls = 0;
    const upstream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('{"ok":')); } });
    const response = await fetchOpenRouterFlex(testFetch(async () => { calls++; return new Response(upstream, { headers: { "content-type": "application/json" } }); }), "https://example.test", {}, fake.deps);
    const reader = response.body!.getReader();
    await reader.read();
    const outcome = reader.read().then(() => "resolved", (error: Error) => error.name);
    fake.advance(600_000); await flush();
    expect(await outcome).toBe("TimeoutError");
    expect(calls).toBe(1);
  });

  it("never resends after an accepted stream emits a frame and fails", async () => {
    let calls = 0;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("data: accepted\n\n")); },
      pull(controller) { controller.error(new Error("stream failed")); },
    });
    const response = await fetchOpenRouterFlex(testFetch(async () => { calls++; return new Response(body); }), "https://example.test", {}, clock().deps);
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("accepted");
    await expect(reader.read()).rejects.toThrow("stream failed");
    expect(calls).toBe(1);
  });

  it("never retries other statuses or network failures", async () => {
    for (const status of [200, 400, 401, 402, 403, 408, 429, 502]) {
      let calls = 0;
      const response = await fetchOpenRouterFlex(testFetch(async () => { calls++; return new Response("error", { status }); }), "https://example.test", {}, clock().deps);
      expect(response.status).toBe(status);
      expect(calls).toBe(1);
    }
    let calls = 0;
    await expect(fetchOpenRouterFlex(testFetch(async () => { calls++; throw new Error("network"); }), "https://example.test", {}, clock().deps)).rejects.toThrow("network");
    expect(calls).toBe(1);
  });

  it("aborts a capacity wait without resending", async () => {
    const fake = clock();
    const stop = new AbortController();
    let calls = 0;
    const result = fetchOpenRouterFlex(testFetch(async () => { calls++; return new Response(null, { status: 503 }); }), "https://example.test", { signal: stop.signal }, fake.deps);
    await flush(); stop.abort();
    await expect(result).rejects.toThrow();
    fake.advance(600_000); expect(calls).toBe(1);
  });
});
