import { describe, expect, it, vi } from "vitest";
import { HotelApiClient } from "../src/api-client.js";
import { BookingManager, isRoomSuitable } from "../src/booking-manager.js";
import { HotelState } from "../src/hotel-state.js";
import { Logger } from "../src/logger.js";
import { Booking } from "../src/types.js";

function createMockClient() {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  const logger = new Logger("error", null);
  const client = new HotelApiClient({
    baseUrl: "https://mock.hotel.local/api/hotel/v1",
    apiKey: "test-key",
    fetchImpl: fetchMock as unknown as typeof fetch,
    sleepImpl: async () => {},
    logger
  });
  return { client, fetchMock, logger };
}

function makeBooking(overrides: Partial<Booking> = {}): Booking {
  return {
    id: "bk-1",
    guestName: "Alice Smith",
    roomType: "single",
    status: "confirmed",
    assignedRoom: null,
    stepFree: false,
    comments: "",
    arrivedAtMinutes: null,
    lastEventSeq: 1,
    updatedAtMs: Date.now(),
    ...overrides
  };
}

describe("BookingManager & Room Suitability", () => {
  it("enforces room size hierarchy (never assigns smaller room than booked)", () => {
    const state = new HotelState(null);
    const singleRoom = state.getRoom("201")!;
    const doubleRoom = state.getRoom("203")!;
    const familyRoom = state.getRoom("205")!;

    const familyBooking = makeBooking({ roomType: "family" });
    expect(isRoomSuitable(singleRoom, familyBooking)).toBe(false);
    expect(isRoomSuitable(doubleRoom, familyBooking)).toBe(false);
    expect(isRoomSuitable(familyRoom, familyBooking)).toBe(true);

    const doubleBooking = makeBooking({ roomType: "double" });
    expect(isRoomSuitable(singleRoom, doubleBooking)).toBe(false);
    expect(isRoomSuitable(doubleRoom, doubleBooking)).toBe(true);
    expect(isRoomSuitable(familyRoom, doubleBooking)).toBe(true);
  });

  it("rejects occupied, dirty, or under-repair rooms", () => {
    const state = new HotelState(null);
    const booking = makeBooking();

    state.upsertRoom({ ...state.getRoom("201")!, occupied: true });
    expect(isRoomSuitable(state.getRoom("201")!, booking)).toBe(false);

    state.upsertRoom({ ...state.getRoom("202")!, clean: false });
    expect(isRoomSuitable(state.getRoom("202")!, booking)).toBe(false);

    state.upsertRoom({ ...state.getRoom("203")!, needsRepair: true });
    expect(isRoomSuitable(state.getRoom("203")!, booking)).toBe(false);
  });

  it("enforces step-free guests on floor 1 only (flag and comment)", async () => {
    const state = new HotelState(null);
    const { client, fetchMock, logger } = createMockClient();
    const manager = new BookingManager(state, client, logger);

    // Block all floor 1 single rooms (101, 102) and double/family on floor 1
    for (const num of ["101", "102", "103", "104", "105"]) {
      state.upsertRoom({ ...state.getRoom(num)!, occupied: true });
    }

    const stepFreeBooking = makeBooking({
      id: "bk-sf",
      roomType: "single",
      comments: "Guest uses wheelchair and needs step-free access"
    });
    state.upsertBookingFromEvent(stepFreeBooking, 1);

    const assigned = await manager.assignRoomToBooking("bk-sf");
    expect(assigned).toBeNull();
    const assignCallsBefore = fetchMock.mock.calls.filter((c) =>
      String((c as unknown[])[0]).endsWith("/assign")
    );
    expect(assignCallsBefore).toHaveLength(0);

    // Free room 103 (floor 1 double) -> suitable for step-free single booking
    state.upsertRoom({ ...state.getRoom("103")!, occupied: false });
    const assignedNow = await manager.assignRoomToBooking("bk-sf");
    expect(assignedNow).toBe("103");
    const assignCallsAfter = fetchMock.mock.calls.filter((c) =>
      String((c as unknown[])[0]).endsWith("/assign")
    );
    expect(assignCallsAfter).toHaveLength(1);
  });

  it("never assigns rooms to cancelled bookings and releases room on cancellation", async () => {
    const state = new HotelState(null);
    const { client, fetchMock, logger } = createMockClient();
    const manager = new BookingManager(state, client, logger);

    const booking = makeBooking({ id: "bk-cancel", roomType: "double" });
    state.upsertBookingFromEvent(booking, 1);
    const roomNum = await manager.assignRoomToBooking("bk-cancel");
    expect(roomNum).not.toBeNull();

    manager.handleCancellation("bk-cancel");
    const updatedBooking = state.getBooking("bk-cancel")!;
    expect(updatedBooking.status).toBe("cancelled");
    expect(updatedBooking.assignedRoom).toBeNull();
    expect(state.getRoom(roomNum!)!.assignedBookingId).toBeNull();

    const callsBefore = fetchMock.mock.calls.length;
    const retryAssign = await manager.assignRoomToBooking("bk-cancel");
    expect(retryAssign).toBeNull();
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });

  it("does not unnecessarily move an already accommodated guest and retries within 30m wait", async () => {
    const state = new HotelState(null);
    const { client, fetchMock, logger } = createMockClient();
    const manager = new BookingManager(state, client, logger);

    // Occupy all family rooms temporarily
    for (const num of ["105", "205", "305", "405"]) {
      state.upsertRoom({ ...state.getRoom(num)!, occupied: true });
    }

    const arrivedBooking = makeBooking({
      id: "bk-wait",
      roomType: "family",
      status: "arrived",
      arrivedAtMinutes: 600 // 10:00
    });
    state.upsertBookingFromEvent(arrivedBooking, 1);

    await manager.processPendingArrivals(610);
    expect(state.getBooking("bk-wait")!.assignedRoom).toBeNull();

    // Room 305 becomes vacant & clean at 10:20 (within 30m waiting period)
    state.upsertRoom({ ...state.getRoom("305")!, occupied: false, clean: true });
    await manager.processPendingArrivals(620);
    expect(state.getBooking("bk-wait")!.assignedRoom).toBe("305");

    // Calling assign again should not move the guest
    const callsBefore = fetchMock.mock.calls.length;
    const roomAgain = await manager.assignRoomToBooking("bk-wait");
    expect(roomAgain).toBe("305");
    expect(fetchMock.mock.calls.length).toBe(callsBefore);
  });
});

