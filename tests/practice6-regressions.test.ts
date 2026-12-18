import { describe, expect, it, vi } from "vitest";
import { ApiError, HotelApiClient, normalizeBooking } from "../src/api-client.js";
import {
  BookingManager,
  extractRoomPreferences,
  isRoomSuitable
} from "../src/booking-manager.js";
import { HotelState } from "../src/hotel-state.js";
import { Logger } from "../src/logger.js";

describe("Practice Run A/B Allocation & Network Fixes", () => {
  it("1 & 2. parses minimum-floor phrases and enforces minFloor in isRoomSuitable", () => {
    const state = new HotelState(null);

    const phrases = [
      { text: "Street noise keeps me awake, so please put us on floor 3 or higher.", min: 3 },
      { text: "Prefer third floor or higher please", min: 3 },
      { text: "At least floor 3", min: 3 },
      { text: "Above floor 2", min: 3 },
      { text: "Floor 4 or above", min: 4 }
    ];

    for (const { text, min } of phrases) {
      const booking = normalizeBooking({
        id: "B-MINF",
        room_type: "single",
        comments: text
      });
      expect(extractRoomPreferences(booking).minFloor).toBe(min);
      expect(isRoomSuitable(state.getRoom("101")!, booking)).toBe(false);
      expect(isRoomSuitable(state.getRoom("201")!, booking)).toBe(false);
      expect(isRoomSuitable(state.getRoom("401")!, booking)).toBe(true);
    }
  });

  it("3 & 4. preserves step-free floor-1 restriction and maxFloor=2 restriction", () => {
    const state = new HotelState(null);
    const stepFree = normalizeBooking({
      id: "B-SF",
      room_type: "double",
      comments: "cannot use stairs"
    });
    expect(stepFree.stepFree).toBe(true);
    expect(isRoomSuitable(state.getRoom("103")!, stepFree)).toBe(true);
    expect(isRoomSuitable(state.getRoom("203")!, stepFree)).toBe(false);
    expect(isRoomSuitable(state.getRoom("305")!, stepFree)).toBe(false);

    const heights = normalizeBooking({
      id: "B-HT",
      room_type: "single",
      comments: "scared of heights, nothing above the second floor"
    });
    expect(isRoomSuitable(state.getRoom("201")!, heights)).toBe(true);
    expect(isRoomSuitable(state.getRoom("301")!, heights)).toBe(false);
  });

  it("5 & 6. missing-metadata fallback prefers floor 1, while known minFloor overrides floor-1 preference", async () => {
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

    // Case A: missing metadata at 25m fallback -> prefers eligible floor-1 largest room (105)
    state.updateHotelTime("15:29", 929, true, false);
    state.upsertBookingFromEvent(
      normalizeBooking({ id: "B-NO-META", status: "arrived", arrived_at_minutes: 903 }),
      1
    );
    const rA = await manager.assignRoomToBooking("B-NO-META");
    expect(rA).toBe("105");

    // Case B: Daniel Ito with explicit minFloor=3 -> must NOT get floor 1 or 2
    state.upsertBookingFromEvent(
      normalizeBooking({
        id: "B-DANIEL",
        guest_name: "Daniel Ito",
        room_type: "single",
        status: "arrived",
        arrived_at_minutes: 900,
        comments: "Street noise keeps me awake, so please put us on floor 3 or higher."
      }),
      2
    );
    const rB = await manager.assignRoomToBooking("B-DANIEL");
    expect(rB).toBe("301");
  });

  it("7 & 8. children, room-size, occupied, dirty, and reserved rooms remain enforced", () => {
    const state = new HotelState(null);
    const familyKids = normalizeBooking({
      id: "B-FAM",
      room_type: "single",
      children: 2
    });
    expect(isRoomSuitable(state.getRoom("101")!, familyKids)).toBe(false);
    expect(isRoomSuitable(state.getRoom("103")!, familyKids)).toBe(false);
    expect(isRoomSuitable(state.getRoom("105")!, familyKids)).toBe(true);

    state.upsertRoom({ ...state.getRoom("105")!, occupied: true });
    expect(isRoomSuitable(state.getRoom("105")!, familyKids)).toBe(false);

    state.upsertRoom({ ...state.getRoom("205")!, clean: false });
    expect(isRoomSuitable(state.getRoom("205")!, familyKids)).toBe(false);

    state.upsertRoom({ ...state.getRoom("305")!, assignedBookingId: "B-OTHER" });
    expect(isRoomSuitable(state.getRoom("305")!, familyKids)).toBe(false);
  });

  it("9. network retry handles temporary GET failures with bounded retries and never retries 404/410", async () => {
    let getAttempts = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/status")) {
        getAttempts++;
        if (getAttempts <= 4) {
          throw new TypeError("fetch failed");
        }
        return new Response(JSON.stringify({ hotel_time: "16:00", day_started: true }), {
          status: 200
        });
      }
      if (url.endsWith("/bookings")) {
        return new Response("Gone", { status: 410 });
      }
      return new Response("Not Found", { status: 404 });
    });

    const client = new HotelApiClient({
      baseUrl: "https://mock.hotel.local/api/hotel/v1",
      apiKey: "test-key",
      maxRetries: 3,
      baseRetryDelayMs: 1,
      fetchImpl: fetchMock as unknown as typeof fetch,
      sleepImpl: async () => {},
      logger: new Logger("error", null)
    });

    // Bounded GET retries (4 retries = 5 attempts) recover from temporary network outage
    const status = await client.getStatus();
    expect(status.hotelTime).toBe("16:00");
    expect(getAttempts).toBe(5);

    // Permanent 410 is never retried
    const callsBefore410 = fetchMock.mock.calls.length;
    await expect(client.getBookings()).rejects.toBeInstanceOf(ApiError);
    expect(fetchMock.mock.calls.length - callsBefore410).toBe(1);
  });

  it("10. existing valid assignments are preserved", async () => {
    const fetchMock = vi.fn();
    const state = new HotelState(null);
    const manager = new BookingManager(
      state,
      new HotelApiClient({
        baseUrl: "https://mock.hotel.local/api/hotel/v1",
        apiKey: "test-key",
        fetchImpl: fetchMock as unknown as typeof fetch,
        sleepImpl: async () => {}
      }),
      new Logger("error", null)
    );

    state.upsertBookingFromEvent(
      normalizeBooking({
        id: "B-EXIST",
        guest_name: "Existing Guest",
        room_type: "double",
        status: "confirmed",
        assigned_room: "204"
      }),
      1
    );

    const room = await manager.assignRoomToBooking("B-EXIST");
    expect(room).toBe("204");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

