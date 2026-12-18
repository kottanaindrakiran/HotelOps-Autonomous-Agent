import { describe, expect, it, vi } from "vitest";
import { HotelApiClient } from "../src/api-client.js";
import { BookingManager, isRoomSuitable } from "../src/booking-manager.js";
import { GuestMessageManager } from "../src/guest-message-manager.js";
import { HotelState } from "../src/hotel-state.js";
import { Logger } from "../src/logger.js";
import { Booking } from "../src/types.js";

function makeBooking(overrides: Partial<Booking> = {}): Booking {
  return {
    id: "bk-1",
    guestName: "Guest",
    roomType: "single",
    status: "confirmed",
    assignedRoom: null,
    stepFree: false,
    comments: "",
    arrivedAtMinutes: null,
    lastEventSeq: 0,
    updatedAtMs: Date.now(),
    ...overrides
  };
}

describe("Critical Fixes Regression Suite (Practice Run 2 -> 3)", () => {
  it("1. Existing guest is never moved unnecessarily across repeated assignment calls", async () => {
    const assignCalls: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/rooms")) return new Response(JSON.stringify([]), { status: 200 });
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

    state.upsertBookingFromEvent(makeBooking({ id: "B1", status: "confirmed" }), 0);
    const firstRoom = await manager.assignRoomToBooking("B1");
    expect(firstRoom).toBeTruthy();

    // Subsequent calls must return the exact same room without calling POST /assign again
    const secondRoom = await manager.assignRoomToBooking("B1");
    const thirdRoom = await manager.assignRoomToBooking("B1");
    expect(secondRoom).toBe(firstRoom);
    expect(thirdRoom).toBe(firstRoom);
    expect(assignCalls).toHaveLength(1);
  });

  it("2 & 3. Existing assigned room survives GET /bookings reconciliation even with null API room and lastEventSeq=0", () => {
    const state = new HotelState(null);
    state.upsertBookingFromEvent(
      makeBooking({
        id: "B-LOCAL",
        status: "confirmed",
        assignedRoom: "302",
        lastEventSeq: 0
      }),
      0
    );

    // Stale GET /bookings returns assignedRoom: null
    state.reconcileBookingsFromApi([
      makeBooking({
        id: "B-LOCAL",
        status: "confirmed",
        assignedRoom: null,
        lastEventSeq: 0
      })
    ]);

    expect(state.getBooking("B-LOCAL")!.assignedRoom).toBe("302");
  });

  it("4. One reply 409 does not block the next message and does not retry indefinitely", async () => {
    const replyCalls: Array<{ message_id: string; text: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/reply")) {
        const body = JSON.parse(String(init?.body)) as { message_id: string; text: string };
        replyCalls.push(body);
        if (body.message_id === "M101") {
          return new Response("Already replied", { status: 409 });
        }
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
    const msgManager = new GuestMessageManager(state, client, logger);

    msgManager.ingestMessage("M101", "What time is checkout?", 600);
    msgManager.ingestMessage("M102", "I need a refund!", 605);

    await msgManager.processPendingMessages(610);

    // M101 failed with 409, M102 STILL succeeded!
    expect(replyCalls.map((c) => c.message_id)).toEqual(["M101", "M102"]);
    expect(state.getMessage("M101")!.replied).toBe(true);
    expect(state.getMessage("M102")!.replied).toBe(true);

    // Subsequent cycle must NOT retry M101 indefinitely
    await msgManager.processPendingMessages(620);
    expect(replyCalls).toHaveLength(2);
  });

  it("5. Wheelchair guest receives a suitable floor-1 room", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/rooms")) return new Response(JSON.stringify([]), { status: 200 });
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

    state.upsertBookingFromEvent(
      makeBooking({
        id: "B-WC",
        roomType: "double",
        comments: "Guest travels with a wheelchair"
      }),
      1
    );

    const assigned = await manager.assignRoomToBooking("B-WC");
    expect(["103", "104", "105"]).toContain(assigned);
  });

  it("6. Family guest never receives a single or double room", () => {
    const state = new HotelState(null);
    const familyBooking = makeBooking({ roomType: "family" });

    expect(isRoomSuitable(state.getRoom("101")!, familyBooking)).toBe(false);
    expect(isRoomSuitable(state.getRoom("202")!, familyBooking)).toBe(false);
    expect(isRoomSuitable(state.getRoom("303")!, familyBooking)).toBe(false);
    expect(isRoomSuitable(state.getRoom("404")!, familyBooking)).toBe(false);
    expect(isRoomSuitable(state.getRoom("205")!, familyBooking)).toBe(true);
  });

  it("7 & 8. Dirty, cleaning-in-progress, and occupied rooms are never assigned", () => {
    const state = new HotelState(null);
    const booking = makeBooking({ roomType: "single" });

    state.upsertRoom({ ...state.getRoom("201")!, clean: false });
    state.upsertRoom({ ...state.getRoom("202")!, cleaningInProgress: true });
    state.upsertRoom({ ...state.getRoom("301")!, occupied: true });

    expect(isRoomSuitable(state.getRoom("201")!, booking)).toBe(false);
    expect(isRoomSuitable(state.getRoom("202")!, booking)).toBe(false);
    expect(isRoomSuitable(state.getRoom("301")!, booking)).toBe(false);
  });

  it("9. Concurrent arrivals cannot receive the same room", async () => {
    const assignCalls: Array<{ booking_id: string; room: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/rooms")) return new Response(JSON.stringify([]), { status: 200 });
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

    state.upsertBookingFromEvent(makeBooking({ id: "C1", roomType: "family", status: "arrived" }), 1);
    state.upsertBookingFromEvent(makeBooking({ id: "C2", roomType: "family", status: "arrived" }), 2);

    const [r1, r2] = await Promise.all([
      manager.assignRoomToBooking("C1"),
      manager.assignRoomToBooking("C2")
    ]);

    expect(r1).toBeTruthy();
    expect(r2).toBeTruthy();
    expect(r1).not.toBe(r2);
    expect(new Set(assignCalls.map((c) => c.room)).size).toBe(2);
  });

  it("10. API rate limit of max 5 requests per second is respected", async () => {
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

    await Promise.all(Array.from({ length: 6 }, () => client.getStatus()));
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(sleepCalls.length).toBeGreaterThanOrEqual(1);
  });

  it("11. HTTP 404 on POST /reply does NOT mark replied=true, stops retrying, and continues queue", async () => {
    const replyCalls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/reply")) {
        const body = JSON.parse(String(init?.body)) as { message_id: string };
        replyCalls.push(body.message_id);
        if (body.message_id === "M404") {
          return new Response("Not Found", { status: 404 });
        }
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
    const msgManager = new GuestMessageManager(state, client, logger);

    msgManager.ingestMessage("M404", "Hello?", 600);
    msgManager.ingestMessage("M200", "Need extra pillows?", 605);

    await msgManager.processPendingMessages(610);
    expect(replyCalls).toEqual(["M404", "M200"]);
    expect(state.getMessage("M404")!.replied).toBe(false);
    expect(state.getMessage("M404")!.replyStatus).toBe("not_found");
    expect(state.getMessage("M200")!.replied).toBe(true);
    expect(state.getMessage("M200")!.replyStatus).toBe("replied");

    // Must not retry M404 indefinitely
    await msgManager.processPendingMessages(620);
    expect(replyCalls).toEqual(["M404", "M200"]);
  });

  it("12. Cancellation via reconcileBookingsFromApi clears assignedRoom and releases room", () => {
    const state = new HotelState(null);
    state.upsertBookingFromEvent(
      makeBooking({ id: "B-CXL", status: "confirmed", assignedRoom: "203" }),
      0
    );
    state.upsertRoom({ ...state.getRoom("203")!, assignedBookingId: "B-CXL" });

    state.reconcileBookingsFromApi([
      makeBooking({ id: "B-CXL", status: "cancelled", assignedRoom: null })
    ]);

    expect(state.getBooking("B-CXL")!.status).toBe("cancelled");
    expect(state.getBooking("B-CXL")!.assignedRoom).toBeNull();
    expect(state.getRoom("203")!.assignedBookingId).toBeNull();
  });

  it("13. booking.changed upgrades confirmed booking from single to family and releases old room after replacement", async () => {
    const assignCalls: Array<{ booking_id: string; room: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/rooms")) return new Response(JSON.stringify([]), { status: 200 });
      if (String(input).endsWith("/assign")) {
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

    state.upsertBookingFromEvent(makeBooking({ id: "B-UPG", roomType: "single", status: "confirmed" }), 1);
    const oldRoom = (await manager.assignRoomToBooking("B-UPG"))!;
    expect(oldRoom).toBe("201");

    // Upgrade to family before check-in
    state.upsertBookingFromEvent(makeBooking({ id: "B-UPG", roomType: "family", status: "confirmed" }), 2);
    const newRoom = await manager.handleBookingChanged("B-UPG");

    expect(newRoom).toBe("205");
    expect(state.getBooking("B-UPG")!.assignedRoom).toBe("205");
    expect(state.getRoom("201")!.assignedBookingId).toBeNull();
    expect(state.getRoom("205")!.assignedBookingId).toBe("B-UPG");
    expect(assignCalls).toHaveLength(2);
  });

  it("14. booking.changed with step_free=true moves confirmed guest from floor 2 to floor 1", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/rooms")) return new Response(JSON.stringify([]), { status: 200 });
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

    state.upsertBookingFromEvent(makeBooking({ id: "B-SF", roomType: "double", status: "confirmed" }), 1);
    const initial = await manager.assignRoomToBooking("B-SF");
    expect(initial).toBe("203");

    state.upsertBookingFromEvent(
      makeBooking({ id: "B-SF", roomType: "double", status: "confirmed", stepFree: true }),
      2
    );
    const moved = await manager.handleBookingChanged("B-SF");
    expect(["103", "104", "105"]).toContain(moved);
    expect(state.getRoom("203")!.assignedBookingId).toBeNull();
  });

  it("15. booking.changed keeps existing room if still suitable, and keeps old room if no replacement exists", async () => {
    const assignCalls: Array<{ booking_id: string; room: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/rooms")) return new Response(JSON.stringify([]), { status: 200 });
      if (String(input).endsWith("/assign")) {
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

    state.upsertBookingFromEvent(makeBooking({ id: "B-KEEP", roomType: "double", status: "confirmed" }), 1);
    await manager.assignRoomToBooking("B-KEEP");
    expect(assignCalls).toHaveLength(1);

    // Unchanged requirement -> must NOT call POST /assign again
    state.upsertBookingFromEvent(
      makeBooking({ id: "B-KEEP", roomType: "double", status: "confirmed", comments: "late arrival" }),
      2
    );
    const kept = await manager.handleBookingChanged("B-KEEP");
    expect(kept).toBe("203");
    expect(assignCalls).toHaveLength(1);

    // Occupy all family rooms so no replacement exists when upgraded to family
    for (const num of ["105", "205", "305", "405"]) {
      state.upsertRoom({ ...state.getRoom(num)!, occupied: true });
    }
    state.upsertBookingFromEvent(makeBooking({ id: "B-KEEP", roomType: "family", status: "confirmed" }), 3);
    const fallback = await manager.handleBookingChanged("B-KEEP");
    // Must keep old room 203 intact and NOT assign an unsuitable room
    expect(fallback).toBe("203");
    expect(state.getRoom("203")!.assignedBookingId).toBe("B-KEEP");
    expect(assignCalls).toHaveLength(1);
  });

  it("16. booking.changed never moves an already checked-in guest automatically", async () => {
    const assignCalls: Array<{ booking_id: string; room: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/rooms")) return new Response(JSON.stringify([]), { status: 200 });
      if (String(input).endsWith("/assign")) {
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

    state.upsertBookingFromEvent(
      makeBooking({ id: "B-IN", roomType: "single", status: "checked_in", assignedRoom: "201" }),
      1
    );
    state.upsertRoom({ ...state.getRoom("201")!, occupied: true, assignedBookingId: "B-IN" });

    state.upsertBookingFromEvent(
      makeBooking({ id: "B-IN", roomType: "family", status: "checked_in", stepFree: true }),
      2
    );
    const result = await manager.handleBookingChanged("B-IN");
    expect(result).toBe("201");
    expect(assignCalls).toHaveLength(0);
  });
});

