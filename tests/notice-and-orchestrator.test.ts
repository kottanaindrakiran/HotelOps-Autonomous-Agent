import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { HotelApiClient } from "../src/api-client.js";
import { HotelState } from "../src/hotel-state.js";
import { Logger } from "../src/logger.js";
import { HotelOrchestrator } from "../src/orchestrator.js";

const ALLOWED_PATHS = new Set([
  "/status",
  "/rooms",
  "/bookings",
  "/events",
  "/assign",
  "/clean",
  "/repair",
  "/reply"
]);

describe("Orchestrator, Event Deduplication, Deadlines & Notice Handling", () => {
  it("deduplicates events, prioritizes newer event state over stale /bookings, and handles notices", async () => {
    let eventsCallCount = 0;
    const requestedPaths: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const pathname = new URL(url).pathname.replace("/api/hotel/v1", "");
      requestedPaths.push(pathname);
      expect(ALLOWED_PATHS.has(pathname)).toBe(true);
      if (url.endsWith("/status")) {
        return new Response(
          JSON.stringify({ hotel_time: "09:00", day_started: true, day_ended: false }),
          { status: 200 }
        );
      }
      if (url.includes("/events")) {
        eventsCallCount++;
        // Return the same event twice to verify deduplication
        return new Response(
          JSON.stringify([
            {
              id: "evt-1",
              seq: 1,
              type: "booking.created",
              hotel_time: "09:00",
              payload: {
                id: "bk-100",
                guest_name: "Diana",
                room_type: "double",
                status: "confirmed"
              }
            },
            {
              id: "evt-2",
              seq: 2,
              type: "booking.cancelled",
              hotel_time: "09:05",
              payload: { booking_id: "bk-100" }
            },
            {
              id: "evt-3",
              seq: 3,
              type: "notice",
              hotel_time: "09:10",
              payload: {
                id: "notice-pipe",
                title: "Water shutoff on floor 2",
                message: "Close floor 2 rooms for plumbing inspection by 10:30",
                deadline: "10:30"
              }
            }
          ]),
          { status: 200 }
        );
      }
      if (url.endsWith("/rooms")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.endsWith("/bookings")) {
        // Stale /bookings still reports bk-100 as confirmed!
        return new Response(
          JSON.stringify([
            {
              id: "bk-100",
              guest_name: "Diana",
              room_type: "double",
              status: "confirmed"
            }
          ]),
          { status: 200 }
        );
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
      refreshIntervalMs: 0
    });

    await orchestrator.runSingleCycle();
    await orchestrator.runSingleCycle();

    expect(eventsCallCount).toBe(2);
    // Newer event cancellation must win over stale /bookings "confirmed"
    expect(state.getBooking("bk-100")!.status).toBe("cancelled");

    // Notice must have blocked all floor 2 rooms (201..205) and completed verification
    const notice = state.getNotice("notice-pipe")!;
    expect(notice.status).toBe("completed");
    expect(notice.affectedRooms).toEqual(["201", "202", "203", "204", "205"]);
    for (const num of notice.affectedRooms) {
      expect(state.getRoom(num)!.outOfOrder).toBe(true);
    }

    // Deduplication: evt-1..3 only processed once and no unsupported endpoints called
    expect(state.hasProcessedEvent("evt-1")).toBe(true);
    expect(state.hasProcessedEvent("evt-3")).toBe(true);
    expect(requestedPaths.every((p) => ALLOWED_PATHS.has(p))).toBe(true);
  });

  it("recovers persisted state after restart without duplicating API mutations", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hotelops-restart-"));
    const stateFile = path.join(tmpDir, "state.json");

    try {
      const postCalls: string[] = [];
      const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "POST") {
          postCalls.push(`${method} ${new URL(url).pathname}`);
        }
        if (url.includes("/events")) {
          return new Response(
            JSON.stringify([
              {
                id: "evt-msg-1",
                seq: 1,
                type: "message.received",
                hotel_time: "10:00",
                payload: {
                  message_id: "m-1",
                  guest_name: "Grace",
                  message: "What time is breakfast?"
                }
              }
            ]),
            { status: 200 }
          );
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

      // Run 1: processes evt-msg-1 and persists state
      const state1 = new HotelState(stateFile);
      const orch1 = new HotelOrchestrator(state1, client, logger, {
        mode: "practice",
        pollIntervalMs: 10,
        refreshIntervalMs: 10000
      });
      await orch1.runSingleCycle();
      expect(postCalls).toEqual(["POST /api/hotel/v1/reply"]);

      // Run 2 (simulated restart): loads persisted state and replays same event
      const state2 = new HotelState(stateFile);
      expect(state2.load()).toBe(true);
      expect(state2.getLastEventId()).toBe("evt-msg-1");
      expect(state2.getMessage("m-1")?.replied).toBe(true);

      const orch2 = new HotelOrchestrator(state2, client, logger, {
        mode: "practice",
        pollIntervalMs: 10,
        refreshIntervalMs: 10000
      });
      await orch2.runSingleCycle();

      // Still only 1 POST /reply call total
      expect(postCalls).toEqual(["POST /api/hotel/v1/reply"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("tracks outstanding deadlines ordered by urgency", () => {
    const state = new HotelState(null);
    state.upsertBookingFromEvent(
      {
        id: "bk-arrived",
        guestName: "Evan",
        roomType: "single",
        status: "arrived",
        assignedRoom: null,
        stepFree: false,
        comments: "",
        arrivedAtMinutes: 600,
        lastEventSeq: 1,
        updatedAtMs: Date.now()
      },
      1
    );
    state.upsertMessage({
      id: "msg-1",
      content: "Need help",
      receivedAtMinutes: 600,
      deadlineMinutes: 720,
      topics: ["question"],
      escalate: false,
      replied: false
    });

    const deadlines = state.getOutstandingDeadlines();
    expect(deadlines).toHaveLength(2);
    expect(deadlines[0]!.kind).toBe("allocation_wait");
    expect(deadlines[0]!.dueMinutes).toBe(630);
    expect(deadlines[1]!.kind).toBe("message_reply");
    expect(deadlines[1]!.dueMinutes).toBe(720);
  });
});

