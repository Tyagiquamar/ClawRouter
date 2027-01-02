import { describe, expect, it, vi } from "vitest";
import { fetchWithRetry } from "./retry.js";

describe("fetchWithRetry abort and cleanup behavior", () => {
  it("throws immediately when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const mockFetch = vi.fn<typeof fetch>();

    await expect(
      fetchWithRetry(
        mockFetch,
        "https://example.com/api",
        { signal: controller.signal },
        {
          maxRetries: 3,
          baseDelayMs: 50,
        },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("does not retry when fetch rejects with AbortError", async () => {
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    const mockFetch = vi.fn(async () => {
      throw abortErr;
    });

    await expect(
      fetchWithRetry(mockFetch, "https://example.com/api", undefined, {
        maxRetries: 3,
        baseDelayMs: 50,
      }),
    ).rejects.toBe(abortErr);

    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("cancels backoff sleep and skips retry when aborted during delay", async () => {
    const controller = new AbortController();
    const mockFetch = vi.fn(async () => new Response("rate limited", { status: 429 }));

    const start = Date.now();
    const promise = fetchWithRetry(
      mockFetch,
      "https://example.com/api",
      { signal: controller.signal },
      { maxRetries: 2, baseDelayMs: 5000 },
    );

    setTimeout(() => controller.abort(), 30);

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - start).toBeLessThan(1000);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("cancels discarded response bodies before retrying", async () => {
    const cancelSpy = vi.fn(async () => {});
    const body = new ReadableStream<Uint8Array>({
      cancel: cancelSpy,
    });
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(body, { status: 503 }))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    const res = await fetchWithRetry(mockFetch, "https://example.com/api", undefined, {
      maxRetries: 1,
      baseDelayMs: 1,
    });

    expect(res.status).toBe(200);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it("does not cancel body of final retryable response", async () => {
    const cancelSpy = vi.fn(async () => {});
    const body = new ReadableStream<Uint8Array>({
      cancel: cancelSpy,
    });
    const mockFetch = vi.fn(async () => new Response(body, { status: 502 }));

    const res = await fetchWithRetry(mockFetch, "https://example.com/api", undefined, {
      maxRetries: 0,
      baseDelayMs: 1,
    });

    expect(res.status).toBe(502);
    expect(cancelSpy).not.toHaveBeenCalled();
  });

  it("clamps negative Retry-After seconds to 0", async () => {
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response("busy", { status: 429, headers: { "retry-after": "-5" } }),
      )
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    const start = Date.now();
    const res = await fetchWithRetry(mockFetch, "https://example.com/api", undefined, {
      maxRetries: 1,
      baseDelayMs: 2000,
    });

    expect(res.status).toBe(200);
    expect(Date.now() - start).toBeLessThan(500);
  });

  it("supports HTTP-date Retry-After header", async () => {
    const futureDate = new Date(Date.now() + 1200).toUTCString();
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response("busy", { status: 429, headers: { "retry-after": futureDate } }),
      )
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    const start = Date.now();
    const res = await fetchWithRetry(mockFetch, "https://example.com/api", undefined, {
      maxRetries: 1,
      baseDelayMs: 10,
    });

    expect(res.status).toBe(200);
    expect(Date.now() - start).toBeGreaterThanOrEqual(150);
  });

  it("throws the network error instead of returning a canceled retryable response", async () => {
    const networkErr = new Error("socket hang up");
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockRejectedValueOnce(networkErr);

    await expect(
      fetchWithRetry(mockFetch, "https://example.com/api", undefined, {
        maxRetries: 1,
        baseDelayMs: 1,
      }),
    ).rejects.toBe(networkErr);

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("does not block retry abort handling on an unread response clone during cleanup", async () => {
    const controller = new AbortController();
    const response = new Response("unavailable", { status: 503 });
    const retainedClone = response.clone();
    const mockFetch = vi.fn(async () => response);

    const start = Date.now();
    const promise = fetchWithRetry(
      mockFetch,
      "https://example.com/api",
      { signal: controller.signal },
      { maxRetries: 1, baseDelayMs: 5000 },
    );

    setTimeout(() => controller.abort(), 30);

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - start).toBeLessThan(1000);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    await retainedClone.body?.cancel();
  });

  it("uses fallback delay for malformed fractional Retry-After values like 1.5", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const mockFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response("busy", { status: 429, headers: { "retry-after": "1.5" } }),
        )
        .mockResolvedValueOnce(new Response("ok", { status: 200 }));

      const promise = fetchWithRetry(mockFetch, "https://example.com/api", undefined, {
        maxRetries: 1,
        baseDelayMs: 1000,
      });

      await vi.advanceTimersByTimeAsync(999);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 1000);

      await vi.advanceTimersByTimeAsync(1);
      const res = await promise;
      expect(res.status).toBe(200);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      setTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("splits HTTP-date Retry-After delays beyond 2^31-1 ms into timer-safe abort-aware chunks", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const warningSpy = vi.spyOn(process, "emitWarning");
    try {
      const now = Date.UTC(2027, 0, 1, 0, 0, 0);
      vi.setSystemTime(now);
      const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
      const maxTimeoutMs = 2_147_483_647;
      const futureDate = new Date(now + thirtyDaysMs).toUTCString();
      const controller = new AbortController();

      const mockFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response("busy", { status: 429, headers: { "retry-after": futureDate } }),
        )
        .mockResolvedValueOnce(new Response("ok", { status: 200 }));

      const promise = fetchWithRetry(
        mockFetch,
        "https://example.com/api",
        { signal: controller.signal },
        { maxRetries: 1, baseDelayMs: 500 },
      );

      await vi.advanceTimersByTimeAsync(maxTimeoutMs);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(warningSpy).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ type: "TimeoutOverflowWarning" }),
      );
      for (const [, delay] of setTimeoutSpy.mock.calls) {
        if (typeof delay === "number") {
          expect(delay).toBeLessThanOrEqual(maxTimeoutMs);
        }
      }

      await vi.advanceTimersByTimeAsync(thirtyDaysMs - maxTimeoutMs);
      const res = await promise;
      expect(res.status).toBe(200);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      warningSpy.mockRestore();
      setTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("aborts cleanly during a chunked long Retry-After wait", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.UTC(2027, 0, 1, 0, 0, 0);
      vi.setSystemTime(now);
      const futureDate = new Date(now + 30 * 24 * 60 * 60 * 1000).toUTCString();
      const controller = new AbortController();

      const mockFetch = vi.fn(
        async () => new Response("busy", { status: 429, headers: { "retry-after": futureDate } }),
      );

      const promise = fetchWithRetry(
        mockFetch,
        "https://example.com/api",
        { signal: controller.signal },
        { maxRetries: 1, baseDelayMs: 500 },
      );
      const rejection = expect(promise).rejects.toMatchObject({ name: "AbortError" });

      await vi.advanceTimersByTimeAsync(1000);
      controller.abort();

      await rejection;
      expect(mockFetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles valid integer seconds, past HTTP-date, and non-date Retry-After values", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.UTC(2027, 0, 1, 0, 0, 0);
      vi.setSystemTime(now);

      const runCase = async (headerValue: string, expectedDelayMs: number) => {
        const mockFetch = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            new Response("busy", { status: 429, headers: { "retry-after": headerValue } }),
          )
          .mockResolvedValueOnce(new Response("ok", { status: 200 }));

        const promise = fetchWithRetry(mockFetch, "https://example.com/api", undefined, {
          maxRetries: 1,
          baseDelayMs: 500,
        });

        if (expectedDelayMs > 0) {
          await vi.advanceTimersByTimeAsync(expectedDelayMs - 1);
          expect(mockFetch).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(1);
        }
        const res = await promise;
        expect(res.status).toBe(200);
        expect(mockFetch).toHaveBeenCalledTimes(2);
      };

      await runCase("1", 1000);
      await runCase("not-a-date", 500);
      await runCase(new Date(now - 5000).toUTCString(), 0);
    } finally {
      vi.useRealTimers();
    }
  });
});
