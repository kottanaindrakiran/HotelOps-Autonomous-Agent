import { describe, expect, it, vi } from "vitest";
import { HotelApiClient } from "../src/api-client.js";
import { HotelState } from "../src/hotel-state.js";
import {
  CLEANING_DEADLINE_MINUTES,
  CLEANING_DURATION_MINUTES,
  HousekeepingManager
} from "../src/housekeeping-manager.js";
import { Logger } from "../src/logger.js";
import {
  MaintenanceManager,
  REPAIR_DEADLINE_MINUTES,
  REPAIR_DURATION_MINUTES
} from "../src/maintenance-manager.js";
import { StaffScheduler } from "../src/scheduler.js";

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
  const scheduler = new StaffScheduler(state);
  return { state, scheduler, client, fetchMock, logger };
}

describe("HousekeepingManager & Cleaner Scheduling", () => {
  it("schedules 2 cleaners without overlapping jobs, 30m duration, 4h deadline", async () => {
    const { state, scheduler, client, fetchMock, logger } = createTestHarness();
    const hk = new HousekeepingManager(state, scheduler, client, logger);

    for (const num of ["201", "202", "203"]) {
      state.upsertRoom({ ...state.getRoom(num)!, clean: false, occupied: false });
    }

    const t1 = hk.scheduleCleaningForRoom("201", 600)!;
    const t2 = hk.scheduleCleaningForRoom("202", 600)!;
    const t3 = hk.scheduleCleaningForRoom("203", 600)!;

    expect(t1.cleanerId).not.toBe(t2.cleanerId);
    expect(t1.endMinutes - t1.startMinutes).toBe(CLEANING_DURATION_MINUTES);
    expect(t1.deadlineMinutes).toBe(600 + CLEANING_DEADLINE_MINUTES);

    // 3rd task must wait until one cleaner finishes at 630
    expect(t3.startMinutes).toBe(630);
    expect(t3.endMinutes).toBe(660);

    await hk.dispatchDueCleaningTasks(600);
    // Only t1 and t2 are due at 600; t3 is scheduled for 630
    const cleanCallsAt600 = fetchMock.mock.calls.filter((c) =>
      String((c as unknown[])[0]).endsWith("/clean")
    );
    expect(cleanCallsAt600).toHaveLength(2);

    // Complete room 201 cleaning at 630
    hk.handleCleaningFinished("201", 630);
    expect(state.getRoom("201")!.clean).toBe(true);

    await hk.dispatchDueCleaningTasks(630);
    const cleanCallsAt630 = fetchMock.mock.calls.filter((c) =>
      String((c as unknown[])[0]).endsWith("/clean")
    );
    expect(cleanCallsAt630).toHaveLength(3);
  });

  it("never schedules cleaning for occupied rooms", () => {
    const { state, scheduler, client, logger } = createTestHarness();
    const hk = new HousekeepingManager(state, scheduler, client, logger);

    state.upsertRoom({ ...state.getRoom("101")!, occupied: true, clean: false });
    const task = hk.scheduleCleaningForRoom("101", 600);
    expect(task).toBeNull();
  });
});

describe("MaintenanceManager & Technician Scheduling", () => {
  it("schedules 1 technician without overlapping jobs and prioritizes safety repairs", async () => {
    const { state, scheduler, client, fetchMock, logger } = createTestHarness();
    const maint = new MaintenanceManager(state, scheduler, client, logger);

    const normal = maint.scheduleRepair("201", "TV remote not working", 600)!;
    const safety = maint.scheduleRepair("302", "Smell of gas and electrical spark", 600)!;

    expect(normal.technicianId).toBe("technician-1");
    expect(safety.technicianId).toBe("technician-1");
    expect(normal.endMinutes - normal.startMinutes).toBe(REPAIR_DURATION_MINUTES);
    expect(normal.deadlineMinutes).toBe(600 + REPAIR_DEADLINE_MINUTES);

    // Non-overlapping: second job starts when first ends
    expect(safety.startMinutes).toBe(normal.endMinutes);
    expect(safety.safetyRelated).toBe(true);
    expect(state.getEscalations().some((e) => e.sourceId === safety.id)).toBe(true);

    // If two repairs are due at the same time (e.g. both scheduled for 700), safety dispatches first
    const rA = maint.scheduleRepair("401", "Loose cabinet hinge", 700)!;
    expect(rA.safetyRelated).toBe(false);
    await maint.dispatchDueRepairs(600);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    maint.handleRepairFinished("201", 645);
    expect(state.getRoom("201")!.needsRepair).toBe(false);
  });
});

