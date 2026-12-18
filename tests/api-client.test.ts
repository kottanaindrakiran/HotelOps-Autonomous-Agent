import { describe, expect, it, vi } from "vitest";
import { ApiError, HotelApiClient } from "../src/api-client.js";
import { Logger } from "../src/logger.js";

describe("HotelApiClient Contract, Retry, Auth & Rate Limiting", () => {
  it("calls all supported GET and POST endpoints with exact contract paths and payloads", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });

      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer contract-key");

      if (url.endsWith("/status")) {
        return new Response(
          JSON.stringify({ hotel_time: "08:00", day_started: true, day_ended: false }),
          { status: 200 }
        );
      }
      if (url.endsWith("/rooms")) {
        return new Response(
          JSON.stringify([{ number: "101", floor: 1, type: "single", occupied: false, clean: true }]),
          { status: 200 }
        );
      }
      if (url.endsWith("/bookings")) {
        return new Response(
          JSON.stringify([
            { id: "bk-1", guest_name: "Alice", room_type: "single", status: "confirmed" }
          ]),
          { status: 200 }
        );
      }
      if (url.includes("/events")) {
        return new Response(
          JSON.stringify([
            { id: "evt-10", seq: 10, type: "booking.created", hotel_time: "08:00", payload: {} }
          ]),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const client = new HotelApiClient({
      baseUrl: "https://mock.hotel.local/api/hotel/v1",
      apiKey: "contract-key",
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {},
      logger: new Logger("error", null)
    });

    await client.getStatus();
    await client.getRooms();
    await client.getBookings();
    await client.getEvents("evt-9");
    await client.assignRoom("bk-1", "101");
    await client.dispatchCleaning("101");
    await client.dispatchRepair("203");
    await client.replyToMessage("msg-1", "We are on it.", ["room_problem"], false);

    expect(calls).toEqual([
      { method: "GET", url: "https://mock.hotel.local/api/hotel/v1/status", body: undefined },
      { method: "GET", url: "https://mock.hotel.local/api/hotel/v1/rooms", body: undefined },
      { method: "GET", url: "https://mock.hotel.local/api/hotel/v1/bookings", body: undefined },
      {
        method: "GET",
        url: "https://mock.hotel.local/api/hotel/v1/events?after=evt-9",
        body: undefined
      },
      {
        method: "POST",
        url: "https://mock.hotel.local/api/hotel/v1/assign",
        body: { booking_id: "bk-1", room: "101" }
      },
      {
        method: "POST",
        url: "https://mock.hotel.local/api/hotel/v1/clean",
        body: { room: "101" }
      },
      {
        method: "POST",
        url: "https://mock.hotel.local/api/hotel/v1/repair",
        body: { room: "203" }
      },
      {
        method: "POST",
        url: "https://mock.hotel.local/api/hotel/v1/reply",
        body: {
          message_id: "msg-1",
          text: "We are on it.",
          topics: ["room_problem"],
          escalate: false
        }
      }
    ]);
  });

  it("enforces max 5 requests per second rate limit", async () => {
    const sleepCalls: number[] = [];
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ hotel_time: "08:00", day_started: true }), { status: 200 })
    );

    const client = new HotelApiClient({
      baseUrl: "https://mock.hotel.local/api/hotel/v1",
      apiKey: "rate-key",
      requestsPerSecond: 5,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async (ms: number) => {
        sleepCalls.push(ms);
        await new Promise((r) => setTimeout(r, 15));
      },
      logger: new Logger("error", null)
    });

    await Promise.all(Array.from({ length: 7 }, () => client.getStatus()));
    expect(fetchMock).toHaveBeenCalledTimes(7);
    expect(sleepCalls.length).toBeGreaterThanOrEqual(2);
  });

  it("sends Authorization Bearer header and retries transient 503/429 responses", async () => {
    let attempts = 0;
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      attempts++;
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer secret-test-key");

      if (attempts === 1) {
        return new Response("Service Unavailable", { status: 503 });
      }
      if (attempts === 2) {
        return new Response("Rate Limited", {
          status: 429,
          headers: { "Retry-After": "0.01" }
        });
      }
      return new Response(
        JSON.stringify({ hotel_time: "08:30", day_started: true, day_ended: false }),
        { status: 200 }
      );
    });

    const client = new HotelApiClient({
      baseUrl: "https://mock.hotel.local/api/hotel/v1",
      apiKey: "secret-test-key",
      maxRetries: 3,
      baseRetryDelayMs: 1,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {},
      logger: new Logger("error", null)
    });

    const status = await client.getStatus();
    expect(attempts).toBe(3);
    expect(status.hotelTime).toBe("08:30");
    expect(status.dayStarted).toBe(true);
  });

  it("does not retry non-retryable 400 client errors", async () => {
    let attempts = 0;
    const fetchMock = vi.fn(async () => {
      attempts++;
      return new Response("Bad Request", { status: 400 });
    });

    const client = new HotelApiClient({
      baseUrl: "https://mock.hotel.local/api/hotel/v1",
      apiKey: "secret-test-key",
      maxRetries: 3,
      baseRetryDelayMs: 1,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {},
      logger: new Logger("error", null)
    });

    await expect(client.getStatus()).rejects.toBeInstanceOf(ApiError);
    expect(attempts).toBe(1);
  });
});
