import { describe, expect, it, vi } from "vitest";
import { HotelApiClient } from "../src/api-client.js";
import {
  GuestMessageManager,
  SAFETY_MESSAGE_DEADLINE_MINUTES,
  STANDARD_MESSAGE_DEADLINE_MINUTES,
  classifyGuestMessage,
  composeGuestReply
} from "../src/guest-message-manager.js";
import { HotelState } from "../src/hotel-state.js";
import { Logger } from "../src/logger.js";

function createTestHarness() {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  const logger = new Logger("error", null);
  const client = new HotelApiClient({
    baseUrl: "https://mock.hotel.local/api/hotel/v1",
    apiKey: "test-key",
    fetchImpl: fetchMock as unknown as typeof fetch,
    sleepImpl: async () => {},
    logger
  });
  const state = new HotelState(null);
  const manager = new GuestMessageManager(state, client, logger);
  return { state, client, fetchMock, manager };
}

describe("GuestMessageManager Classification & Escalation", () => {
  it("classifies all 8 hospitality topics accurately", () => {
    expect(classifyGuestMessage("The AC is leaking in my room").topics).toContain("room_problem");
    expect(classifyGuestMessage("There is loud party noise next door").topics).toContain("noise");
    expect(classifyGuestMessage("My flight is delayed, late arrival at 21:30").topics).toContain(
      "late_arrival"
    );
    expect(classifyGuestMessage("Can I request an early check-in at 11:00?").topics).toContain(
      "early_checkin"
    );
    expect(classifyGuestMessage("I left my phone charger behind").topics).toContain(
      "lost_property"
    );
    expect(classifyGuestMessage("What time is breakfast served?").topics).toContain("question");
  });

  it("escalates refund requests with 2h deadline and never promises a refund", async () => {
    const { state, fetchMock, manager } = createTestHarness();
    const msg = manager.ingestMessage(
      "msg-refund",
      "The room was cold, I demand a full refund!",
      600,
      { guestName: "Bob" }
    );

    expect(msg.topics).toContain("refund");
    expect(msg.escalate).toBe(true);
    expect(msg.deadlineMinutes).toBe(600 + STANDARD_MESSAGE_DEADLINE_MINUTES);

    const reply = composeGuestReply("Bob", msg.topics, msg.escalate);
    expect(reply.toLowerCase()).not.toContain("will refund");
    expect(reply.toLowerCase()).not.toContain("refund is approved");
    expect(reply.toLowerCase()).toContain("escalated");

    await manager.processPendingMessages(605);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Ensure no duplicate replies on subsequent cycles
    await manager.processPendingMessages(610);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(state.getMessage("msg-refund")!.replied).toBe(true);
  });

  it("escalates safety messages with a 30-minute deadline", () => {
    const { state, manager } = createTestHarness();
    const msg = manager.ingestMessage(
      "msg-safety",
      "I smell smoke and the door lock is broken!",
      700,
      { guestName: "Clara", roomNumber: "304" }
    );

    expect(msg.topics).toContain("safety");
    expect(msg.escalate).toBe(true);
    expect(msg.deadlineMinutes).toBe(700 + SAFETY_MESSAGE_DEADLINE_MINUTES);
    expect(state.getEscalations().some((e) => e.sourceId === "msg-safety")).toBe(true);
  });

  it("does not escalate non-safety, non-refund messages", () => {
    const classification = classifyGuestMessage("Could we have extra towels? Also what time is checkout?");
    expect(classification.escalate).toBe(false);
    expect(classification.deadlineOffsetMinutes).toBe(STANDARD_MESSAGE_DEADLINE_MINUTES);
  });
});

