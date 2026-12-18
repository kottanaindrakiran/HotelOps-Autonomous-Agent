import { describe, expect, it, vi } from "vitest";
import { HotelApiClient, normalizeRoom } from "../src/api-client.js";
import { BookingManager } from "../src/booking-manager.js";
import { HotelState } from "../src/hotel-state.js";
import { HousekeepingManager } from "../src/housekeeping-manager.js";
import { Logger } from "../src/logger.js";
import { HotelOrchestrator } from "../src/orchestrator.js";
import { StaffScheduler } from "../src/scheduler.js";

describe("Forensic Regressions (Practice Run Root Causes)", () => {
  it("refreshes GET /rooms before assignment to prevent assigning dirty or occupied rooms", async () => {
    const assignCalls: Array<{ booking_id: string; room: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/rooms")) {
        // Server says 201 is dirty and 205 is occupied, even though local state thought they were clean/vacant
        return new Response(
          JSON.stringify([
            { room: "201", clean: false, occupied: false },
            { room: "202", clean: true, occupied: false },
            { room: "205", clean: true, occupied: true, current_booking_id: "B-OTHER" },
            { room: "305", clean: true, occupied: false }
          ]),
          { status: 200 }
        );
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

    state.upsertBookingFromEvent(
      {
        id: "B-OLGA",
        guestName: "Olga Lopez",
        roomType: "single",
        status: "arrived",
        assignedRoom: null,
        stepFree: false,
        comments: "",
        arrivedAtMinutes: 800,
        lastEventSeq: 1,
        updatedAtMs: Date.now()
      },
      1
    );
    state.upsertBookingFromEvent(
      {
        id: "B-ELENA",
        guestName: "Elena Quinn",
        roomType: "family",
        status: "arrived",
        assignedRoom: null,
        stepFree: false,
        comments: "",
        arrivedAtMinutes: 800,
        lastEventSeq: 2,
        updatedAtMs: Date.now()
      },
      2
    );

    const olgaRoom = await manager.assignRoomToBooking("B-OLGA");
    const elenaRoom = await manager.assignRoomToBooking("B-ELENA");

    expect(olgaRoom).toBe("202"); // Skipped dirty 201
    expect(elenaRoom).toBe("305"); // Skipped occupied 205
    expect(assignCalls).toEqual([
      { booking_id: "B-OLGA", room: "202" },
      { booking_id: "B-ELENA", room: "305" }
    ]);
  });

  it("rejects empty or invalid room numbers so phantom clean tasks cannot cause 404 loops", () => {
    expect(normalizeRoom({ number: "" })).toBeNull();
    expect(normalizeRoom({ room: "invalid" })).toBeNull();
    expect(normalizeRoom({ room: "201", dirty: true })?.clean).toBe(false);
    expect(normalizeRoom({ room: "205", current_booking_id: "B1" })?.occupied).toBe(true);

    const state = new HotelState(null);
    state.upsertRoom({
      number: "",
      floor: 1,
      type: "single",
      occupied: false,
      clean: false,
      cleaningInProgress: false,
      needsRepair: false,
      repairInProgress: false,
      outOfOrder: false,
      assignedBookingId: null,
      features: []
    });
    expect(state.getRoom("")).toBeUndefined();
  });

  it("does not clobber future cleaner reservations when an earlier cleaning finishes", () => {
    const state = new HotelState(null);
    const scheduler = new StaffScheduler(state);
    const logger = new Logger("error", null);
    const client = new HotelApiClient({
      baseUrl: "https://mock.hotel.local/api/hotel/v1",
      apiKey: "test-key",
      fetchImpl: vi.fn() as unknown as typeof fetch,
      sleepImpl: async () => {},
      logger
    });
    const hk = new HousekeepingManager(state, scheduler, client, logger);

    for (const num of ["103", "403", "405", "104", "203"]) {
      state.upsertRoom({ ...state.getRoom(num)!, clean: false, occupied: false });
    }

    const t1 = hk.scheduleCleaningForRoom("103", 522)!; // cleaner-1: 522-552
    hk.scheduleCleaningForRoom("403", 524); // cleaner-2: 524-554
    const t3 = hk.scheduleCleaningForRoom("405", 539)!; // cleaner-1: 552-582
    hk.scheduleCleaningForRoom("104", 539); // cleaner-2: 554-584

    // Simulate 103 finishing at 552 while 405 is already reserved 552-582
    hk.handleCleaningFinished(t1.roomNumber, 552);
    expect(state.getStaffMember(t3.cleanerId)!.busyUntilMinutes).toBe(582);

    // Scheduling 203 at 562 must NOT overlap 552-582
    const t5 = hk.scheduleCleaningForRoom("203", 562)!;
    expect(t5.startMinutes).toBeGreaterThanOrEqual(582);
  });

  it("reads message.received payload.text and isolates subsystem errors so notices and replies still run", async () => {
    const replyCalls: Array<Record<string, unknown>> = [];
    const repairCalls: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/events")) {
        return new Response(
          JSON.stringify([
            {
              id: "E1",
              seq: 1,
              type: "message.received",
              hotel_time: "10:00",
              payload: {
                message_id: "M-TEXT",
                guest_name: "Liam",
                room: "203",
                text: "The lock is broken and I smell smoke, I want a refund!"
              }
            },
            {
              id: "E2",
              seq: 2,
              type: "notice",
              hotel_time: "10:02",
              payload: {
                id: "N-1",
                title: "Deep clean room 204",
                message: "Deep clean room 204 before 12:00",
                deadline: "12:00"
              }
            }
          ]),
          { status: 200 }
        );
      }
      if (url.endsWith("/clean")) {
        // Simulate transient 409 busy cleaner on /clean
        return new Response("Cleaner busy", { status: 409 });
      }
      if (url.endsWith("/reply")) {
        replyCalls.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/repair")) {
        repairCalls.push(JSON.parse(String(init?.body)));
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
    const orchestrator = new HotelOrchestrator(state, client, logger, {
      mode: "practice",
      pollIntervalMs: 10,
      refreshIntervalMs: 10000
    });

    await orchestrator.runSingleCycle();

    // Message was classified from payload.text, escalated, and replied despite /clean 409!
    expect(replyCalls).toHaveLength(1);
    expect(replyCalls[0]!.escalate).toBe(true);
    expect(replyCalls[0]!.topics).toEqual(expect.arrayContaining(["safety", "refund"]));
    expect(String(replyCalls[0]!.text).toLowerCase()).not.toContain("will refund");

    // Safety repair was dispatched
    expect(repairCalls).toEqual([{ room: "203" }]);
  });
});

