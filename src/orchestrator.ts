import { ApiError, HotelApiClient, normalizeBooking } from "./api-client.js";
import { BookingManager, shouldPreassignConfirmedBooking } from "./booking-manager.js";
import { GuestMessageManager } from "./guest-message-manager.js";
import { HotelState } from "./hotel-state.js";
import { HousekeepingManager } from "./housekeeping-manager.js";
import { Logger } from "./logger.js";
import { MaintenanceManager } from "./maintenance-manager.js";
import { NoticeManager } from "./notice-manager.js";
import { StaffScheduler } from "./scheduler.js";
import { ExecutionMode, HotelEvent, parseHotelTimeToMinutes } from "./types.js";

export interface OrchestratorOptions {
  mode: ExecutionMode;
  pollIntervalMs: number;
  refreshIntervalMs: number;
  maxTicks?: number;
}

export class HotelOrchestrator {
  readonly scheduler: StaffScheduler;
  readonly bookingManager: BookingManager;
  readonly housekeepingManager: HousekeepingManager;
  readonly maintenanceManager: MaintenanceManager;
  readonly guestMessageManager: GuestMessageManager;
  readonly noticeManager: NoticeManager;

  private lastRefreshMs = 0;
  private currentEventLabel = "idle";
  private running = false;

  constructor(
    readonly state: HotelState,
    readonly apiClient: HotelApiClient,
    readonly logger: Logger,
    private readonly options: OrchestratorOptions
  ) {
    this.scheduler = new StaffScheduler(state);
    this.bookingManager = new BookingManager(state, apiClient, logger);
    this.housekeepingManager = new HousekeepingManager(
      state,
      this.scheduler,
      apiClient,
      logger
    );
    this.maintenanceManager = new MaintenanceManager(
      state,
      this.scheduler,
      apiClient,
      logger
    );
    this.guestMessageManager = new GuestMessageManager(state, apiClient, logger);
    this.noticeManager = new NoticeManager(
      state,
      this.bookingManager,
      this.housekeepingManager,
      this.maintenanceManager,
      logger
    );
  }

  stop(): void {
    this.running = false;
  }

  async run(): Promise<void> {
    this.state.load();
    this.running = true;

    this.logger.info("orchestrator", "Starting HotelOps autonomous engine", {
      mode: this.options.mode,
      restoredLastEventId: this.state.getLastEventId()
    });

    // Wait for hotel day to start on the interview website, then begin immediately
    let ticks = 0;
    while (this.running) {
      if (this.options.maxTicks !== undefined && ticks >= this.options.maxTicks) {
        break;
      }
      ticks++;

      try {
        const status = await this.apiClient.getStatus();
        this.state.updateHotelTime(
          status.hotelTime,
          status.hotelMinutes,
          status.dayStarted,
          status.dayEnded
        );
        this.logger.setHotelTime(status.hotelTime);

        if (!status.dayStarted) {
          this.currentEventLabel = "waiting_for_day_start";
          this.renderDashboard();
          await sleep(this.options.pollIntervalMs);
          continue;
        }

        await this.runSingleCycle();

        if (status.dayEnded) {
          this.logger.info("orchestrator", "Hotel day ended, saving final state", {
            hotelTime: status.hotelTime
          });
          this.state.save();
          this.renderDashboard();
          break;
        }
      } catch (err) {
        if (err instanceof ApiError && err.statusCode === 410) {
          this.logger.info("orchestrator", "Hotel day ended (410 Gone), saving state and stopping");
          this.state.save();
          break;
        }
        this.logger.error("orchestrator", "Error in main loop", {
          error: err instanceof Error ? err.message : String(err)
        });
      }

      await sleep(this.options.pollIntervalMs);
    }
  }

  async runSingleCycle(): Promise<void> {
    const nowMs = Date.now();
    if (nowMs - this.lastRefreshMs >= this.options.refreshIntervalMs) {
      await this.refreshStateFromApi();
      this.lastRefreshMs = nowMs;
    }

    const events = await this.apiClient.getEvents(this.state.getLastEventId());
    for (const event of events) {
      if (this.state.hasProcessedEvent(event.id)) {
        continue;
      }
      this.currentEventLabel = `${event.type} (${event.id})`;
      await this.handleEvent(event);
      this.state.markEventProcessed(event);
    }

    const currentMinutes = this.state.getHotelMinutes();

    // Process pending operational queues & deadlines with fault isolation
    const steps: Array<[string, () => Promise<void>]> = [
      ["booking-arrivals", () => this.bookingManager.processPendingArrivals(currentMinutes)],
      ["maintenance", () => this.maintenanceManager.dispatchDueRepairs(currentMinutes)],
      ["housekeeping", () => this.housekeepingManager.scanAndScheduleDirtyRooms(currentMinutes)],
      ["guest-messaging", () => this.guestMessageManager.processPendingMessages(currentMinutes)],
      ["notices", () => this.noticeManager.processPendingNotices(currentMinutes)]
    ];

    for (const [stepName, fn] of steps) {
      try {
        await fn();
      } catch (err) {
        if (err instanceof ApiError && err.statusCode === 410) {
          throw err;
        }
        this.logger.error("orchestrator", `Error in ${stepName} step`, {
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }

    this.checkDeadlines(currentMinutes);
    this.state.save();
    this.renderDashboard();
  }

  async refreshStateFromApi(): Promise<void> {
    const [rooms, bookings] = await Promise.all([
      this.apiClient.getRooms(),
      this.apiClient.getBookings()
    ]);

    this.state.reconcileRoomsFromApi(rooms);
    this.state.reconcileBookingsFromApi(bookings);
  }

  async handleEvent(event: HotelEvent): Promise<void> {
    const currentMinutes =
      parseHotelTimeToMinutes(event.hotelTime) ?? this.state.getHotelMinutes();
    const payload = event.payload;

    switch (event.type) {
      case "booking.created": {
        const existing = this.state.getBooking(String(payload.id ?? payload.booking_id ?? ""));
        const booking = normalizeBooking({ ...payload, seq: event.seq });
        this.state.upsertBookingFromEvent(booking, event.seq);
        const merged = this.state.getBooking(booking.id);
        if (!merged) break;

        if (merged.status === "cancelled") {
          this.bookingManager.handleCancellation(merged.id);
          break;
        }

        if (
          merged.status !== "checked_out" &&
          merged.status !== "checked_in" &&
          !merged.assignedRoom &&
          !existing?.assignedRoom &&
          (merged.status === "arrived" ||
            shouldPreassignConfirmedBooking(merged, currentMinutes))
        ) {
          await this.bookingManager.assignRoomToBooking(merged.id);
        }
        break;
      }

      case "booking.changed": {
        const booking = normalizeBooking({ ...payload, seq: event.seq });
        this.state.upsertBookingFromEvent(booking, event.seq);
        const merged = this.state.getBooking(booking.id);
        if (!merged) break;

        if (merged.status === "cancelled") {
          this.bookingManager.handleCancellation(merged.id);
          break;
        }

        if (merged.status !== "checked_out" && merged.status !== "checked_in") {
          await this.bookingManager.handleBookingChanged(merged.id);
        }
        break;
      }

      case "booking.cancelled": {
        const bookingId = String(payload.booking_id ?? payload.id ?? "");
        if (bookingId) {
          this.bookingManager.handleCancellation(bookingId);
        }
        break;
      }

      case "guest.arrived": {
        const bookingId = String(payload.booking_id ?? payload.id ?? "");
        const existing = this.state.getBooking(bookingId);
        const incoming = normalizeBooking({
          ...payload,
          id: bookingId,
          status: "arrived",
          arrived_at_minutes: currentMinutes,
          seq: event.seq
        });

        const booking = existing
          ? {
              ...existing,
              guestName:
                existing.guestName === "Guest" && incoming.guestName !== "Guest"
                  ? incoming.guestName
                  : existing.guestName,
              roomType:
                existing.hasExplicitRoomType === false && incoming.hasExplicitRoomType
                  ? incoming.roomType
                  : existing.roomType,
              hasExplicitRoomType:
                existing.hasExplicitRoomType || incoming.hasExplicitRoomType,
              comments: existing.comments || incoming.comments,
              stepFree: existing.stepFree || incoming.stepFree,
              children: existing.children ?? incoming.children,
              checkinTime: existing.checkinTime ?? incoming.checkinTime,
              checkoutTime: existing.checkoutTime ?? incoming.checkoutTime,
              status: "arrived" as const,
              arrivedAtMinutes: existing.arrivedAtMinutes ?? currentMinutes
            }
          : incoming;

        if (booking.guestName === "Guest" || booking.hasExplicitRoomType === false || !booking.comments) {
          this.logger.warn("orchestrator", "Incomplete booking metadata on guest.arrived", {
            bookingId,
            payloadKeys: Object.keys(payload),
            missingGuestName: booking.guestName === "Guest",
            missingRoomType: booking.hasExplicitRoomType === false,
            missingComments: !booking.comments,
            missingStepFreeField:
              payload.step_free === undefined && payload.stepFree === undefined
          });
        }

        this.state.upsertBookingFromEvent(booking, event.seq);
        const merged = this.state.getBooking(booking.id) ?? booking;
        if (merged.assignedRoom) {
          // Re-verify existing room against newly merged arrival metadata before check-in
          await this.bookingManager.handleBookingChanged(merged.id);
          const afterReeval = this.state.getBooking(merged.id);
          const finalRoom = afterReeval?.assignedRoom ?? merged.assignedRoom;
          if (afterReeval) {
            this.state.upsertBookingFromEvent(
              { ...afterReeval, status: "checked_in" },
              event.seq
            );
          }
          const room = this.state.getRoom(finalRoom);
          if (room) {
            this.state.upsertRoom({
              ...room,
              occupied: true,
              assignedBookingId: merged.id
            });
          }
        } else {
          const assigned = await this.bookingManager.assignRoomToBooking(merged.id);
          if (assigned) {
            const updated = this.state.getBooking(merged.id);
            if (updated) {
              this.state.upsertBookingFromEvent(
                { ...updated, status: "checked_in" },
                event.seq
              );
            }
            const room = this.state.getRoom(assigned);
            if (room) {
              this.state.upsertRoom({ ...room, occupied: true, assignedBookingId: merged.id });
            }
          }
        }
        break;
      }

      case "guest.checked_out": {
        const bookingId = String(payload.booking_id ?? payload.id ?? "");
        const existing = this.state.getBooking(bookingId);
        const roomNumber = String(
          payload.room ?? payload.room_number ?? existing?.assignedRoom ?? ""
        ).trim();

        if (existing) {
          this.state.upsertBookingFromEvent(
            { ...existing, status: "checked_out" },
            event.seq
          );
        }

        if (roomNumber) {
          const room = this.state.getRoom(roomNumber);
          if (room) {
            this.state.upsertRoom({
              ...room,
              occupied: false,
              clean: false,
              assignedBookingId: null
            });
            this.housekeepingManager.scheduleCleaningForRoom(roomNumber, currentMinutes);
          }
        }
        break;
      }

      case "message.received": {
        const messageId = String(payload.message_id ?? payload.id ?? event.id);
        const content = String(
          payload.text ?? payload.message ?? payload.content ?? payload.body ?? ""
        );
        const bookingId =
          typeof payload.booking_id === "string" ? payload.booking_id : undefined;
        const guestName =
          typeof payload.guest_name === "string" ? payload.guest_name : undefined;
        const rawRoom = payload.room ?? payload.room_number;
        const resolvedRoom =
          typeof rawRoom === "string" || typeof rawRoom === "number"
            ? String(rawRoom)
            : bookingId
              ? (this.state.getBooking(bookingId)?.assignedRoom ?? undefined)
              : undefined;

        const msg = this.guestMessageManager.ingestMessage(
          messageId,
          content,
          currentMinutes,
          {
            ...(bookingId ? { bookingId } : {}),
            ...(guestName ? { guestName } : {}),
            ...(resolvedRoom ? { roomNumber: resolvedRoom } : {})
          }
        );

        // If message reports a room problem or safety issue with a room, schedule repair
        if (
          resolvedRoom &&
          (msg.topics.includes("room_problem") || msg.topics.includes("safety"))
        ) {
          this.maintenanceManager.scheduleRepair(
            resolvedRoom,
            content,
            currentMinutes,
            msg.topics.includes("safety")
          );
        }
        break;
      }

      case "cleaning.finished": {
        const roomNumber = String(payload.room ?? payload.room_number ?? "").trim();
        if (roomNumber) {
          this.housekeepingManager.handleCleaningFinished(roomNumber, currentMinutes);
        }
        break;
      }

      case "repair.finished": {
        const roomNumber = String(payload.room ?? payload.room_number ?? "").trim();
        if (roomNumber) {
          this.maintenanceManager.handleRepairFinished(roomNumber, currentMinutes);
        }
        break;
      }

      case "notice": {
        const noticeId = String(payload.notice_id ?? payload.id ?? event.id);
        this.noticeManager.ingestNotice(noticeId, payload, currentMinutes);
        break;
      }

      default:
        this.logger.warn("orchestrator", "Unhandled event type", {
          eventId: event.id,
          type: event.type
        });
        break;
    }
  }

  private checkDeadlines(currentMinutes: number): void {
    const deadlines = this.state.getOutstandingDeadlines();
    for (const d of deadlines) {
      const remaining = d.dueMinutes - currentMinutes;
      if (remaining <= 0) {
        this.logger.error("deadlines", "Deadline breached", {
          id: d.id,
          kind: d.kind,
          targetId: d.targetId,
          description: d.description,
          overdueMinutes: Math.abs(remaining)
        });
      } else if (remaining <= 15) {
        this.logger.warn("deadlines", "Deadline approaching", {
          id: d.id,
          kind: d.kind,
          targetId: d.targetId,
          remainingMinutes: remaining
        });
      }
    }
  }

  renderDashboard(): void {
    const snapshot = this.state.getSnapshot();
    const assignments = Object.values(snapshot.bookings)
      .filter((b) => b.assignedRoom && b.status !== "cancelled")
      .map((b) => `${b.id}->${b.assignedRoom}(${b.status})`);
    const cleanings = Object.values(snapshot.cleaningTasks)
      .filter((t) => t.status !== "completed")
      .map((t) => `${t.roomNumber}:${t.cleanerId}[${t.status}]`);
    const repairs = Object.values(snapshot.repairTasks)
      .filter((t) => t.status !== "completed")
      .map((t) => `${t.roomNumber}:${t.technicianId}[${t.status}${t.safetyRelated ? ",SAFETY" : ""}]`);
    const messages = Object.values(snapshot.messages);
    const repliedCount = messages.filter((m) => m.replied).length;
    const notices = Object.values(snapshot.notices).map(
      (n) => `${n.id}:${n.status}`
    );
    const deadlines = this.state.getOutstandingDeadlines();

    console.log(
      [
        `\n=== HotelOps Dashboard [${snapshot.hotelTime}] (mode=${this.options.mode}) ===`,
        `Event: ${this.currentEventLabel}`,
        `Room Assignments (${assignments.length}): ${assignments.join(", ") || "none"}`,
        `Cleaning Tasks (${cleanings.length} active): ${cleanings.join(", ") || "none"}`,
        `Repair Tasks (${repairs.length} active): ${repairs.join(", ") || "none"}`,
        `Guest Messages: ${repliedCount}/${messages.length} replied`,
        `Escalations (${snapshot.escalations.length}): ${snapshot.escalations.map((e) => `${e.sourceType}:${e.sourceId}`).join(", ") || "none"}`,
        `Outstanding Deadlines (${deadlines.length}): ${deadlines.slice(0, 5).map((d) => `${d.kind}:${d.targetId}@${d.dueMinutes}m`).join(", ") || "none"}`,
        `Notice Progress (${notices.length}): ${notices.join(", ") || "none"}`
      ].join("\n")
    );
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

