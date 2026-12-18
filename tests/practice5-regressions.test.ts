import { describe, expect, it, vi } from "vitest";
import { HotelApiClient, normalizeBooking } from "../src/api-client.js";
import { BookingManager, isRoomSuitable } from "../src/booking-manager.js";
import { HotelState } from "../src/hotel-state.js";
import { Logger } from "../src/logger.js";
import { HotelOrchestrator } from "../src/orchestrator.js";

describe("Practice Run 5 Minimal Fix Regressions", () => {
  it("normalizes nested booking and guest objects while preserving flat compatibility", () => {
    const nested = normalizeBooking({
      id: "B-NESTED",
      booking: {
        room_type: "double",
        comments: "My sister is joining me now, so we need a bigger bed than I booked.",
        children: 0
      },
      guest: {
        name: "Zoe Ahmed",
        step_free: false
      }
    });

    expect(nested.guestName).toBe("Zoe Ahmed");
    expect(nested.roomType).toBe("double");
    expect(nested.hasExplicitRoomType).toBe(true);
    expect(nested.comments).toContain("bigger bed");
    expect(nested.stepFree).toBe(false);

    const minimal = normalizeBooking({ id: "B-MIN", status: "arrived" });
    expect(minimal.guestName).toBe("Guest");
    expect(minimal.hasExplicitRoomType).toBe(false);
  });

  it("enriches an existing incomplete booking from guest.arrived and respects Zoe's bigger-bed requirement", async () => {
    const assignCalls: Array<{ booking_id: string; room: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/events")) {
        return new Response(
          JSON.stringify([
            {
              id: "E1",
              seq: 1,
              type: "guest.arrived",
              hotel_time: "14:29",
              payload: {
                booking_id: "B6242",
                guest: { name: "Zoe Ahmed" },
                booking: {
                  room_type: "single",
                  comments: "My sister is joining me now, so we need a bigger bed than I booked."
                }
              }
            }
          ]),
          { status: 200 }
        );
      }
      if (url.endsWith("/rooms") || url.endsWith("/bookings")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.endsWith("/assign")) {
        assignCalls.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const logger = new Logger("error", null);
    const client = new HotelApiClient({
      baseUrl: "https://mock.hotel.local/api/hotel/v1",
      apiKey: "test-key",
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {},
      logger
    });
    const state = new HotelState(null);

    // Pre-existing incomplete booking record
    state.upsertBookingFromEvent(normalizeBooking({ id: "B6242", status: "confirmed" }), 0);

    const orchestrator = new HotelOrchestrator(state, client, logger, {
      mode: "practice",
      pollIntervalMs: 10,
      refreshIntervalMs: 10000
    });

    await orchestrator.runSingleCycle();

    const zoe = state.getBooking("B6242")!;
    expect(zoe.guestName).toBe("Zoe Ahmed");
    expect(zoe.assignedRoom).toBe("203"); // Double room, NOT 402/201 single!
    expect(assignCalls).toEqual([{ booking_id: "B6242", room: "203" }]);
    expect(isRoomSuitable(state.getRoom("402")!, zoe)).toBe(false);
  });

  it("defers unsafe default single assignment when essential metadata is missing, then assigns once enriched", async () => {
    let bookingsPayload: unknown[] = [];
    const assignCalls: Array<{ booking_id: string; room: string }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/bookings")) {
        return new Response(JSON.stringify(bookingsPayload), { status: 200 });
      }
      if (url.endsWith("/rooms")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.endsWith("/assign")) {
        assignCalls.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const logger = new Logger("error", null);
    const client = new HotelApiClient({
      baseUrl: "https://mock.hotel.local/api/hotel/v1",
      apiKey: "test-key",
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {},
      logger
    });
    const state = new HotelState(null);
    state.updateHotelTime("15:48", 948, true, false);
    const manager = new BookingManager(state, client, logger);

    // Minimal arrival without room_type or guest_name
    state.upsertBookingFromEvent(
      normalizeBooking({ id: "B6254", status: "arrived", arrived_at_minutes: 948 }),
      1
    );

    const firstAttempt = await manager.assignRoomToBooking("B6254");
    expect(firstAttempt).toBeNull();
    expect(assignCalls).toHaveLength(0);

    // Calling again immediately does NOT hammer GET /bookings in a tight loop
    await manager.assignRoomToBooking("B6254");
    const bookingsCalls = fetchMock.mock.calls.filter((c) =>
      String((c as unknown[])[0]).endsWith("/bookings")
    );
    expect(bookingsCalls).toHaveLength(1);

    // Now GET /bookings catches up via periodic refresh / event with Jack Usman's real double requirement
    bookingsPayload = [
      {
        id: "B6254",
        guest_name: "Jack Usman",
        room_type: "double",
        status: "arrived"
      }
    ];
    state.reconcileBookingsFromApi(
      bookingsPayload.map((b) => normalizeBooking(b as Record<string, unknown>))
    );

    const secondAttempt = await manager.assignRoomToBooking("B6254");
    expect(secondAttempt).toBe("203");
    expect(assignCalls).toEqual([{ booking_id: "B6254", room: "203" }]);
  });

  it("at 25-minute wait fallback with still-missing metadata, assigns before 30m preferring larger room over single", async () => {
    const assignCalls: Array<{ booking_id: string; room: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/bookings") || url.endsWith("/rooms")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.endsWith("/assign")) {
        assignCalls.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const logger = new Logger("error", null);
    const client = new HotelApiClient({
      baseUrl: "https://mock.hotel.local/api/hotel/v1",
      apiKey: "test-key",
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {},
      logger
    });
    const state = new HotelState(null);
    const manager = new BookingManager(state, client, logger);

    // Guest arrived at 15:45 (945m) with missing metadata
    state.upsertBookingFromEvent(
      normalizeBooking({ id: "B-UNK", status: "arrived", arrived_at_minutes: 945 }),
      1
    );

    // At 16:10 (970m, 25 minutes elapsed, < 30m deadline), fallback triggers
    state.updateHotelTime("16:10", 970, true, false);
    const assigned = await manager.assignRoomToBooking("B-UNK");
    expect(assigned).toBe("105"); // Prefers eligible floor-1 largest room (105) over upper-floor 305/405
    expect(assignCalls).toEqual([{ booking_id: "B-UNK", room: "105" }]);
  });

  it("keeps existing valid assignments unchanged on guest.arrived", async () => {
    const assignCalls: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/events")) {
        return new Response(
          JSON.stringify([
            {
              id: "E1",
              seq: 1,
              type: "guest.arrived",
              hotel_time: "17:30",
              payload: { booking_id: "B6273" }
            }
          ]),
          { status: 200 }
        );
      }
      if (url.endsWith("/assign")) {
        assignCalls.push(JSON.parse(String(init?.body)));
      }
      if (url.endsWith("/rooms") || url.endsWith("/bookings")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const logger = new Logger("error", null);
    const client = new HotelApiClient({
      baseUrl: "https://mock.hotel.local/api/hotel/v1",
      apiKey: "test-key",
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {},
      logger
    });
    const state = new HotelState(null);
    state.upsertBookingFromEvent(
      normalizeBooking({
        id: "B6273",
        guest_name: "Olga Quinn",
        room_type: "double",
        status: "confirmed",
        assigned_room: "104",
        comments: "My father uses a wheelchair."
      }),
      0
    );

    const orchestrator = new HotelOrchestrator(state, client, logger, {
      mode: "practice",
      pollIntervalMs: 10,
      refreshIntervalMs: 10000
    });

    await orchestrator.runSingleCycle();
    expect(state.getBooking("B6273")!.assignedRoom).toBe("104");
    expect(state.getBooking("B6273")!.status).toBe("checked_in");
    expect(assignCalls).toHaveLength(0);
  });
});

