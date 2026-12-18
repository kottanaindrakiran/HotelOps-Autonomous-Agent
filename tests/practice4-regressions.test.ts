import { describe, expect, it, vi } from "vitest";
import { HotelApiClient, normalizeBooking } from "../src/api-client.js";
import { BookingManager, isRoomSuitable } from "../src/booking-manager.js";
import { classifyGuestMessage } from "../src/guest-message-manager.js";
import { HotelState } from "../src/hotel-state.js";
import { Logger } from "../src/logger.js";
import { HotelOrchestrator } from "../src/orchestrator.js";

describe("Practice Run 4 Forensic Regressions", () => {
  it("extracts comment/guest_comment/special_request aliases and enforces wheelchair floor-1 rule", () => {
    const state = new HotelState(null);
    const quentin = normalizeBooking({
      id: "B2446",
      guest_name: "Quentin Young",
      room_type: "single",
      status: "confirmed",
      comment: "My father uses a wheelchair"
    });

    expect(quentin.stepFree).toBe(true);
    expect(isRoomSuitable(state.getRoom("301")!, quentin)).toBe(false);
    expect(isRoomSuitable(state.getRoom("101")!, quentin)).toBe(true);
  });

  it("enforces bigger-bed and sister-joining comments (never assigns single room)", () => {
    const state = new HotelState(null);
    const liam = normalizeBooking({
      id: "B-LIAM",
      guest_name: "Liam Quinn",
      room_type: "single",
      status: "confirmed",
      guest_comment: "My sister is joining me now, so we need a bigger bed than I booked"
    });

    expect(isRoomSuitable(state.getRoom("201")!, liam)).toBe(false);
    expect(isRoomSuitable(state.getRoom("202")!, liam)).toBe(false);
    expect(isRoomSuitable(state.getRoom("203")!, liam)).toBe(true);
    expect(isRoomSuitable(state.getRoom("205")!, liam)).toBe(true);
  });

  it("enforces fear-of-heights maxFloor=2 restriction (never assigns floor 3 or 4)", () => {
    const state = new HotelState(null);
    const sam = normalizeBooking({
      id: "B2464",
      guest_name: "Sam Rossi",
      room_type: "single",
      status: "confirmed",
      special_request: "I am scared of heights, nothing above the second floor please"
    });

    expect(isRoomSuitable(state.getRoom("401")!, sam)).toBe(false);
    expect(isRoomSuitable(state.getRoom("301")!, sam)).toBe(false);
    expect(isRoomSuitable(state.getRoom("201")!, sam)).toBe(true);
    expect(isRoomSuitable(state.getRoom("101")!, sam)).toBe(true);
  });

  it("enforces children comment requirement (requires family room, never single or double)", () => {
    const state = new HotelState(null);
    const familyCommentBooking = normalizeBooking({
      id: "B-KIDS",
      guest_name: "Ana Silva",
      room_type: "double",
      status: "confirmed",
      comments: "Travelling with two children, need a crib"
    });

    expect(isRoomSuitable(state.getRoom("201")!, familyCommentBooking)).toBe(false);
    expect(isRoomSuitable(state.getRoom("203")!, familyCommentBooking)).toBe(false);
    expect(isRoomSuitable(state.getRoom("205")!, familyCommentBooking)).toBe(true);
  });

  it("returns null without assigning an unsuitable room when no suitable room is available", async () => {
    const assignCalls: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/rooms")) return new Response(JSON.stringify([]), { status: 200 });
      if (String(input).endsWith("/assign")) {
        assignCalls.push(JSON.parse(String(init?.body)));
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

    // Block all floor 1 & 2 rooms
    for (const floor of [1, 2]) {
      for (let u = 1; u <= 5; u++) {
        state.upsertRoom({ ...state.getRoom(`${floor}0${u}`)!, occupied: true });
      }
    }

    state.upsertBookingFromEvent(
      normalizeBooking({
        id: "B-HEIGHTS",
        guest_name: "Sam Rossi",
        room_type: "single",
        status: "arrived",
        comments: "I am scared of heights, nothing above the second floor please"
      }),
      1
    );

    const assigned = await manager.assignRoomToBooking("B-HEIGHTS");
    expect(assigned).toBeNull();
    expect(assignCalls).toHaveLength(0);
  });

  it("classifies Spanish room_problem, burning-smell safety, and mixed room_problem+question, and dispatches repairs via bookingId", async () => {
    const repairCalls: Array<{ room: string }> = [];
    const replyCalls: Array<{ message_id: string; topics: string[]; escalate: boolean }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/events")) {
        return new Response(
          JSON.stringify([
            {
              id: "E1",
              seq: 1,
              type: "message.received",
              hotel_time: "09:28",
              payload: {
                message_id: "M101",
                booking_id: "B2361",
                text: "La ducha no funciona, sale muy poca agua. ¿Pueden venir a arreglarla?"
              }
            },
            {
              id: "E2",
              seq: 2,
              type: "message.received",
              hotel_time: "12:01",
              payload: {
                message_id: "M103",
                booking_id: "B2347",
                text: "No hot water this morning. Also what time does breakfast finish?"
              }
            },
            {
              id: "E3",
              seq: 3,
              type: "message.received",
              hotel_time: "13:02",
              payload: {
                message_id: "M104",
                booking_id: "B2372",
                text: "There is a burning smell coming from the power socket by my bed."
              }
            }
          ]),
          { status: 200 }
        );
      }
      if (url.endsWith("/repair")) {
        repairCalls.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/reply")) {
        replyCalls.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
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
      normalizeBooking({ id: "B2361", status: "checked_in", assigned_room: "103" }),
      0
    );
    state.upsertBookingFromEvent(
      normalizeBooking({ id: "B2347", status: "checked_in", assigned_room: "205" }),
      0
    );
    state.upsertBookingFromEvent(
      normalizeBooking({ id: "B2372", status: "checked_in", assigned_room: "105" }),
      0
    );

    const orchestrator = new HotelOrchestrator(state, client, logger, {
      mode: "practice",
      pollIntervalMs: 10,
      refreshIntervalMs: 10000
    });

    await orchestrator.runSingleCycle();

    expect(classifyGuestMessage("No hot water this morning. Also what time does breakfast finish?").topics).toEqual(
      expect.arrayContaining(["room_problem", "question"])
    );

    expect(replyCalls).toHaveLength(3);
    const m101 = replyCalls.find((r) => r.message_id === "M101")!;
    const m104 = replyCalls.find((r) => r.message_id === "M104")!;
    expect(m101.topics).toContain("room_problem");
    expect(m104.topics).toContain("safety");
    expect(m104.escalate).toBe(true);

    // At least one repair dispatched immediately (103), others queued non-overlapping for technician-1
    expect(repairCalls.length).toBeGreaterThanOrEqual(1);
    expect(state.getRepairTasks()).toHaveLength(3);
  });
});

