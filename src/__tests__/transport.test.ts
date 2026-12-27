import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { sendPayload } from "../transport";
import type { FlushPayload } from "../types";

let nextStatus = 200;
let nextResponseHeaders: Record<string, string> = {};
let shouldThrow = false;
let lastHeaders: HeadersInit | undefined;
let lastBody = "";
const originalFetch = globalThis.fetch;

function makePayload(): FlushPayload {
  return {
    appKey: "mk_test_key_12345",
    sentAt: Date.now(),
    events: [
      {
        id: crypto.randomUUID(),
        name: "test_event",
        timestamp: Date.now(),
        userId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
        context: {
          sdkVersion: "0.1.0",
          extensionId: "test-ext-id",
          extensionVersion: "1.0.0",
          browser: "chrome",
          browserVersion: "131.0.0.0",
          os: "MacOS",
          locale: "en-US",
          source: "background",
        },
      },
    ],
  };
}

beforeEach(() => {
  globalThis.fetch = vi.fn(async (_input, init) => {
    if (shouldThrow) {
      throw new Error("network down");
    }

    lastHeaders = init?.headers;
    lastBody = typeof init?.body === "string" ? init.body : "";
    return new Response(null, { status: nextStatus, headers: nextResponseHeaders });
  }) as typeof fetch;
});

afterEach(() => {
  nextStatus = 200;
  nextResponseHeaders = {};
  shouldThrow = false;
  lastHeaders = undefined;
  lastBody = "";
  globalThis.fetch = originalFetch;
});

describe("sendPayload", () => {
  it("returns success for 200", async () => {
    nextStatus = 200;
    const result = await sendPayload("https://api.moderok.dev/v1/events", makePayload(), false);
    expect(result).toEqual({ success: true });
  });

  it("returns success for 202", async () => {
    nextStatus = 202;
    const result = await sendPayload("https://api.moderok.dev/v1/events", makePayload(), false);
    expect(result).toEqual({ success: true });
  });

  it("returns non-retryable for 400", async () => {
    nextStatus = 400;
    const result = await sendPayload("https://api.moderok.dev/v1/events", makePayload(), false);
    expect(result).toEqual({ success: false, retryable: false, status: 400 });
  });

  it("returns non-retryable for 403", async () => {
    nextStatus = 403;
    const result = await sendPayload("https://api.moderok.dev/v1/events", makePayload(), false);
    expect(result).toEqual({ success: false, retryable: false, status: 403 });
  });

  it("returns retryable for 429 (usage cap / rate limit)", async () => {
    nextStatus = 429;
    const result = await sendPayload("https://api.moderok.dev/v1/events", makePayload(), false);
    expect(result).toEqual({ success: false, retryable: true, status: 429, retryAfterMs: undefined });
  });

  it("parses a delta-seconds Retry-After header on 429", async () => {
    nextStatus = 429;
    nextResponseHeaders = { "Retry-After": "120" };
    const result = await sendPayload("https://api.moderok.dev/v1/events", makePayload(), false);
    expect(result.retryable).toBe(true);
    expect(result.retryAfterMs).toBe(120_000);
  });

  it("parses an HTTP-date Retry-After header on 503", async () => {
    nextStatus = 503;
    nextResponseHeaders = { "Retry-After": new Date(Date.now() + 60_000).toUTCString() };
    const result = await sendPayload("https://api.moderok.dev/v1/events", makePayload(), false);
    expect(result.retryable).toBe(true);
    expect(result.retryAfterMs).toBeGreaterThan(0);
    expect(result.retryAfterMs).toBeLessThanOrEqual(60_000);
  });

  it("ignores an unparseable Retry-After header", async () => {
    nextStatus = 429;
    nextResponseHeaders = { "Retry-After": "soon" };
    const result = await sendPayload("https://api.moderok.dev/v1/events", makePayload(), false);
    expect(result.retryable).toBe(true);
    expect(result.retryAfterMs).toBeUndefined();
  });

  it("returns retryable for 500", async () => {
    nextStatus = 500;
    const result = await sendPayload("https://api.moderok.dev/v1/events", makePayload(), false);
    expect(result).toEqual({ success: false, retryable: true, status: 500 });
  });

  it("returns retryable for 502", async () => {
    nextStatus = 502;
    const result = await sendPayload("https://api.moderok.dev/v1/events", makePayload(), false);
    expect(result).toEqual({ success: false, retryable: true, status: 502 });
  });

  it("returns retryable for 503", async () => {
    nextStatus = 503;
    const result = await sendPayload("https://api.moderok.dev/v1/events", makePayload(), false);
    expect(result).toEqual({ success: false, retryable: true, status: 503 });
  });

  it("returns retryable on network error", async () => {
    shouldThrow = true;
    const result = await sendPayload("https://api.moderok.dev/v1/events", makePayload(), false);
    expect(result.success).toBe(false);
    expect(result.retryable).toBe(true);
  });

  it("sends Content-Type: text/plain;charset=UTF-8", async () => {
    nextStatus = 200;
    await sendPayload("https://api.moderok.dev/v1/events", makePayload(), false);
    expect((lastHeaders as Record<string, string>)["Content-Type"]).toBe("text/plain;charset=UTF-8");
  });

  it("sends the payload as JSON in the request body", async () => {
    nextStatus = 200;
    const payload = makePayload();
    await sendPayload("https://api.moderok.dev/v1/events", payload, false);

    const parsed = JSON.parse(lastBody);
    expect(parsed.appKey).toBe("mk_test_key_12345");
    expect(parsed.events).toHaveLength(1);
    expect(parsed.events[0].name).toBe("test_event");
  });

  describe("rejected events", () => {
    async function freshSend(status: number, times = 1) {
      vi.resetModules();
      const { sendPayload: send } = await import("../transport");
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      nextStatus = status;
      for (let i = 0; i < times; i += 1) {
        await send("https://api.moderok.dev/v1/events", makePayload(), false);
      }
      const messages = error.mock.calls.map((call) => String(call[0]));
      error.mockRestore();
      return messages;
    }

    it("says the app key is unknown on 401, without debug, and only once", async () => {
      const messages = await freshSend(401, 3);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("Unknown appKey");
    });

    it("prints the status of any other rejection", async () => {
      expect((await freshSend(400))[0]).toContain("(400)");
    });

    it.each([202, 429, 503])("stays quiet on %i", async (status) => {
      expect(await freshSend(status)).toEqual([]);
    });
  });

  it("asks for keepalive only while the body is under the browser's limit", async () => {
    const payload = makePayload();
    await sendPayload("https://api.moderok.dev/v1/events", payload, false);
    payload.events[0].properties = { text: "語".repeat(25_000) };
    await sendPayload("https://api.moderok.dev/v1/events", payload, false);

    const flags = vi.mocked(globalThis.fetch).mock.calls.map(([, init]) => init?.keepalive);
    expect(flags).toEqual([true, false]);
  });
});
