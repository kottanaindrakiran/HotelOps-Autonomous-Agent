import { BookingManager } from "./booking-manager.js";
import { HotelState } from "./hotel-state.js";
import { HousekeepingManager } from "./housekeeping-manager.js";
import { Logger } from "./logger.js";
import { MaintenanceManager, isSafetyRelatedIssue } from "./maintenance-manager.js";
import {
  NoticeAction,
  OperationalNotice,
  parseHotelTimeToMinutes
} from "./types.js";

export function extractNoticeDeadlineMinutes(
  rawDeadline: unknown,
  content: string,
  receivedAtMinutes: number
): number | null {
  if (typeof rawDeadline === "number" && Number.isFinite(rawDeadline)) {
    return rawDeadline;
  }
  if (typeof rawDeadline === "string") {
    const parsed = parseHotelTimeToMinutes(rawDeadline);
    if (parsed !== null) return parsed;
  }

  // Look for "at HH:MM", "by HH:MM", "before HH:MM", or "until HH:MM"
  const byTimeMatch = /\b(?:at|by|before|deadline|due)\s+(\d{1,2}:\d{2})\b/i.exec(content);
  if (byTimeMatch?.[1]) {
    const parsed = parseHotelTimeToMinutes(byTimeMatch[1]);
    if (parsed !== null) return parsed;
  }

  // Look for "within X minutes" or "within X hours"
  const withinMinMatch = /\bwithin\s+(\d+)\s*min(?:ute)?s?\b/i.exec(content);
  if (withinMinMatch?.[1]) {
    return receivedAtMinutes + Number.parseInt(withinMinMatch[1], 10);
  }

  const withinHourMatch = /\bwithin\s+(\d+)\s*hours?\b/i.exec(content);
  if (withinHourMatch?.[1]) {
    return receivedAtMinutes + Number.parseInt(withinHourMatch[1], 10) * 60;
  }

  // Default operational safety net: 60 hotel minutes
  return receivedAtMinutes + 60;
}

const WORD_NUMBERS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5
};

export function extractNoticeHoldUntilMinutes(
  content: string,
  deadlineMinutes: number | null
): number | null {
  if (deadlineMinutes === null) return null;

  const hourMatch =
    /\bfor\s+(\d+|one|two|three|four|five)\s+hours?\b/i.exec(content);
  if (hourMatch?.[1]) {
    const raw = hourMatch[1].toLowerCase();
    const count = WORD_NUMBERS[raw] ?? Number.parseInt(raw, 10);
    if (Number.isFinite(count) && count > 0) {
      return deadlineMinutes + count * 60;
    }
  }

  const minMatch = /\bfor\s+(\d+)\s+min(?:ute)?s?\b/i.exec(content);
  if (minMatch?.[1]) {
    const mins = Number.parseInt(minMatch[1], 10);
    if (Number.isFinite(mins) && mins > 0) {
      return deadlineMinutes + mins;
    }
  }

  return null;
}

export function extractAffectedRooms(
  payload: Record<string, unknown>,
  content: string
): string[] {
  const rooms = new Set<string>();

  if (Array.isArray(payload.affected_rooms)) {
    for (const r of payload.affected_rooms) {
      if (typeof r === "string" || typeof r === "number") {
        rooms.add(String(r));
      }
    }
  }
  if (typeof payload.room_number === "string" || typeof payload.room_number === "number") {
    rooms.add(String(payload.room_number));
  }

  // Explicit room numbers like 101..405
  const roomMatches = content.matchAll(/\b([1-4]0[1-5])\b/g);
  for (const m of roomMatches) {
    if (m[1]) rooms.add(m[1]);
  }

  // Floor-wide references like "floor 2" or "2nd floor"
  const floorMatches = content.matchAll(/\b(?:floor\s*([1-4])|([1-4])(?:st|nd|rd|th)\s*floor)\b/gi);
  for (const m of floorMatches) {
    const floor = m[1] ?? m[2];
    if (floor) {
      for (let unit = 1; unit <= 5; unit++) {
        rooms.add(`${floor}0${unit}`);
      }
    }
  }

  return Array.from(rooms).sort();
}

export function extractAffectedBookings(
  payload: Record<string, unknown>,
  content: string
): string[] {
  const bookings = new Set<string>();

  if (Array.isArray(payload.affected_bookings)) {
    for (const b of payload.affected_bookings) {
      if (typeof b === "string" || typeof b === "number") {
        bookings.add(String(b));
      }
    }
  }
  if (typeof payload.booking_id === "string" || typeof payload.booking_id === "number") {
    bookings.add(String(payload.booking_id));
  }

  const bookingMatches = content.matchAll(/\b(?:booking|res(?:ervation)?)\s*(?:#|id)?\s*[:#]?\s*([A-Za-z0-9_-]{3,})\b/gi);
  for (const m of bookingMatches) {
    if (m[1] && !/^(is|are|was|for|the|and|with)$/i.test(m[1])) {
      bookings.add(m[1]);
    }
  }

  return Array.from(bookings);
}

export class NoticeManager {
  constructor(
    private readonly state: HotelState,
    private readonly bookingManager: BookingManager,
    private readonly housekeepingManager: HousekeepingManager,
    private readonly maintenanceManager: MaintenanceManager,
    private readonly logger: Logger
  ) {}

  ingestNotice(
    noticeId: string,
    payload: Record<string, unknown>,
    receivedAtMinutes: number
  ): OperationalNotice {
    const existing = this.state.getNotice(noticeId);
    if (existing) {
      return existing;
    }

    const title = String(payload.title ?? payload.subject ?? "Operational Notice");
    const content = String(
      payload.body ?? payload.message ?? payload.description ?? payload.text ?? title
    );

    const deadlineMinutes = extractNoticeDeadlineMinutes(
      payload.deadline ?? payload.due_at ?? payload.due_by,
      content,
      receivedAtMinutes
    );
    const holdUntilMinutes = extractNoticeHoldUntilMinutes(content, deadlineMinutes);

    const affectedRooms = extractAffectedRooms(payload, `${title} ${content}`);
    const affectedBookings = extractAffectedBookings(payload, `${title} ${content}`);
    const requiredActions = this.buildResponsePlan(
      noticeId,
      title,
      content,
      affectedRooms,
      affectedBookings
    );

    const notice: OperationalNotice = {
      id: noticeId,
      title,
      content,
      receivedAtMinutes,
      deadlineMinutes,
      holdUntilMinutes,
      affectedRooms,
      affectedBookings,
      requiredActions,
      status: "pending"
    };

    this.state.upsertNotice(notice);
    this.logger.warn("notice-manager", "Received operational notice", {
      noticeId: notice.id,
      title: notice.title,
      deadlineMinutes: notice.deadlineMinutes,
      affectedRooms: notice.affectedRooms,
      affectedBookings: notice.affectedBookings,
      plannedActions: notice.requiredActions.map((a) => `${a.type}:${a.targetId ?? "all"}`)
    });

    return notice;
  }

  buildResponsePlan(
    noticeId: string,
    title: string,
    content: string,
    affectedRooms: string[],
    affectedBookings: string[]
  ): NoticeAction[] {
    const text = `${title} ${content}`.toLowerCase();
    const actions: NoticeAction[] = [];

    const wantsUnblock = /\b(back in service|reopen|re-open|available again|clear(ed)?|resolved)\b/i.test(
      text
    );
    const wantsEvacuate =
      !wantsUnblock &&
      /\b(empty|vacate|evacuate|move(?:d)?|relocate|guests?\s+in\s+(?:those|these)\s+rooms)\b/i.test(
        text
      );
    const wantsBlock =
      !wantsUnblock &&
      (wantsEvacuate ||
        /\b(out of service|out-of-order|out of order|close|closed|block|unavailable|shutoff|shut off|outage|quarantine|fumigat|do not assign|offline|stay that way)\b/i.test(
          text
        ));
    // Only dispatch repairs for an actual reported fault, NOT merely "safety inspector"
    const wantsRepair = /\b(repair|fix|broken|leak|leaking|outage|plumbing|electrical|gas|smoke|fire|damage|malfunction|fault)\b/i.test(
      text
    );
    const wantsClean = /\b(clean|deep clean|sanitize|sanitise|disinfect|housekeeping|hygiene)\b/i.test(
      text
    );
    const wantsReassign = /\b(assign|reassign|relocate|move guest|accommodate)\b/i.test(text);

    for (const roomNumber of affectedRooms) {
      if (wantsBlock) {
        actions.push({
          type: "block_room",
          description: `Mark room ${roomNumber} out of order per notice`,
          targetId: roomNumber,
          completed: false
        });
      } else if (wantsUnblock) {
        actions.push({
          type: "unblock_room",
          description: `Return room ${roomNumber} to operational status`,
          targetId: roomNumber,
          completed: false
        });
      }

      if (wantsEvacuate) {
        actions.push({
          type: "evacuate_room",
          description: `Relocate any guests assigned to or occupying room ${roomNumber}`,
          targetId: roomNumber,
          payload: { excludedRooms: affectedRooms },
          completed: false
        });
      }

      if (wantsRepair) {
        actions.push({
          type: "schedule_repair",
          description: `Schedule repair for room ${roomNumber}: ${title}`,
          targetId: roomNumber,
          payload: { safetyRelated: isSafetyRelatedIssue(text) },
          completed: false
        });
      }

      if (wantsClean) {
        actions.push({
          type: "schedule_cleaning",
          description: `Ensure room ${roomNumber} is clean per notice`,
          targetId: roomNumber,
          completed: false
        });
      }
    }

    if (wantsReassign) {
      for (const bookingId of affectedBookings) {
        actions.push({
          type: "assign_room",
          description: `Assign/reassign suitable room for booking ${bookingId}`,
          targetId: bookingId,
          completed: false
        });
      }
    }

    return actions;
  }

  releaseExpiredNoticeHolds(currentMinutes: number): void {
    for (const notice of this.state.getNotices()) {
      if (
        notice.holdUntilMinutes === null ||
        notice.holdUntilMinutes === undefined ||
        currentMinutes < notice.holdUntilMinutes
      ) {
        continue;
      }

      let releasedAny = false;
      for (const roomNumber of notice.affectedRooms) {
        const room = this.state.getRoom(roomNumber);
        if (
          room &&
          room.outOfOrder &&
          room.blockedByNoticeId === notice.id &&
          !room.needsRepair &&
          !room.repairInProgress
        ) {
          this.state.upsertRoom({
            ...room,
            outOfOrder: false,
            blockedByNoticeId: undefined
          });
          releasedAny = true;
        }
      }

      if (releasedAny) {
        this.logger.info("notice-manager", "Released local room hold after inspection window ended", {
          noticeId: notice.id,
          holdUntilMinutes: notice.holdUntilMinutes,
          currentMinutes,
          affectedRooms: notice.affectedRooms
        });
      }
    }
  }

  async processPendingNotices(currentMinutes: number): Promise<void> {
    this.releaseExpiredNoticeHolds(currentMinutes);

    const pending = this.state
      .getNotices()
      .filter((n) => n.status === "pending" || n.status === "in_progress")
      .sort((a, b) => (a.deadlineMinutes ?? Infinity) - (b.deadlineMinutes ?? Infinity));

    for (const notice of pending) {
      notice.status = "in_progress";
      this.state.upsertNotice(notice);

      for (const action of notice.requiredActions) {
        if (action.completed) continue;

        try {
          await this.executeAction(notice, action, currentMinutes);
          action.completed = true;
        } catch (err) {
          this.logger.error("notice-manager", "Failed executing notice action", {
            noticeId: notice.id,
            actionType: action.type,
            targetId: action.targetId,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }

      const verified = this.verifyNoticeCompletion(notice, currentMinutes);
      if (verified) {
        notice.status = "completed";
        notice.verificationNotes = `Verified all ${notice.requiredActions.length} action(s) at ${currentMinutes}m`;
        this.logger.info("notice-manager", "Notice completed and verified", {
          noticeId: notice.id,
          title: notice.title
        });
      } else if (
        notice.deadlineMinutes !== null &&
        currentMinutes >= notice.deadlineMinutes
      ) {
        notice.status = "failed";
        notice.verificationNotes = "Notice deadline reached before all actions could be verified";
        this.state.recordEscalation(
          "notice",
          notice.id,
          `Notice "${notice.title}" missed deadline`,
          currentMinutes
        );
      }

      this.state.upsertNotice(notice);
    }
  }

  private async executeAction(
    notice: OperationalNotice,
    action: NoticeAction,
    currentMinutes: number
  ): Promise<void> {
    switch (action.type) {
      case "block_room": {
        const roomNumber = action.targetId;
        if (!roomNumber) return;
        const room = this.state.getRoom(roomNumber);
        if (room) {
          this.state.upsertRoom({
            ...room,
            outOfOrder: true,
            blockedByNoticeId: notice.id,
            notes: `Local allocation hold by notice ${notice.id}: ${notice.title}`
          });
        }
        break;
      }

      case "unblock_room": {
        const roomNumber = action.targetId;
        if (!roomNumber) return;
        const room = this.state.getRoom(roomNumber);
        if (room) {
          this.state.upsertRoom({
            ...room,
            outOfOrder: false,
            blockedByNoticeId: undefined,
            needsRepair: false
          });
        }
        break;
      }

      case "evacuate_room": {
        const roomNumber = action.targetId;
        if (!roomNumber) return;
        await this.bookingManager.refreshRoomsSafe();
        const excluded = new Set(
          Array.isArray(action.payload?.excludedRooms)
            ? (action.payload.excludedRooms as string[])
            : notice.affectedRooms
        );

        const occupants = this.state
          .getBookings()
          .filter(
            (b) =>
              b.assignedRoom === roomNumber &&
              b.status !== "cancelled" &&
              b.status !== "checked_out"
          );

        for (const booking of occupants) {
          const movedTo = await this.bookingManager.relocateBookingForNotice(
            booking.id,
            excluded
          );
          if (!movedTo) {
            throw new Error(
              `Could not relocate booking ${booking.id} from room ${roomNumber}`
            );
          }
        }

        const room = this.state.getRoom(roomNumber);
        if (room && room.occupied) {
          throw new Error(`Room ${roomNumber} is still marked occupied on server`);
        }
        break;
      }

      case "schedule_repair": {
        const roomNumber = action.targetId;
        if (!roomNumber) return;
        const safetyRelated = Boolean(action.payload?.safetyRelated);
        this.maintenanceManager.scheduleRepair(
          roomNumber,
          `${notice.title}: ${notice.content}`,
          currentMinutes,
          safetyRelated
        );
        await this.maintenanceManager.dispatchDueRepairs(currentMinutes);
        break;
      }

      case "schedule_cleaning": {
        const roomNumber = action.targetId;
        if (!roomNumber) return;
        await this.bookingManager.refreshRoomsSafe();
        const room = this.state.getRoom(roomNumber);
        const hasOccupant = this.state
          .getBookings()
          .some(
            (b) =>
              b.assignedRoom === roomNumber &&
              b.status !== "cancelled" &&
              b.status !== "checked_out"
          );
        if (!room || room.occupied || hasOccupant) {
          throw new Error(`Room ${roomNumber} is occupied or unavailable for cleaning`);
        }
        if (room.clean) {
          break;
        }
        this.housekeepingManager.scheduleCleaningForRoom(roomNumber, currentMinutes);
        await this.housekeepingManager.dispatchDueCleaningTasks(currentMinutes);
        break;
      }

      case "assign_room": {
        const bookingId = action.targetId;
        if (!bookingId) return;
        const assigned = await this.bookingManager.assignRoomToBooking(bookingId);
        if (!assigned) {
          const booking = this.state.getBooking(bookingId);
          if (booking && booking.status !== "cancelled" && booking.status !== "checked_out") {
            throw new Error(`Could not yet assign room for booking ${bookingId}`);
          }
        }
        break;
      }

      default:
        break;
    }
  }

  verifyNoticeCompletion(notice: OperationalNotice, _currentMinutes: number): boolean {
    const allActionsDone = notice.requiredActions.every((a) => a.completed);
    if (!allActionsDone) return false;

    for (const action of notice.requiredActions) {
      if (action.type === "block_room" && action.targetId) {
        const room = this.state.getRoom(action.targetId);
        if (room && !room.outOfOrder) return false;
      }
      if (action.type === "evacuate_room" && action.targetId) {
        const room = this.state.getRoom(action.targetId);
        const hasOccupant = this.state
          .getBookings()
          .some(
            (b) =>
              b.assignedRoom === action.targetId &&
              b.status !== "cancelled" &&
              b.status !== "checked_out"
          );
        if (room?.occupied || hasOccupant) return false;
      }
      if (action.type === "unblock_room" && action.targetId) {
        const room = this.state.getRoom(action.targetId);
        if (room && room.outOfOrder) return false;
      }
      if (action.type === "schedule_repair" && action.targetId) {
        const hasRepair = this.state
          .getRepairTasks()
          .some((t) => t.roomNumber === action.targetId && t.status !== "failed");
        if (!hasRepair) return false;
      }
      if (action.type === "schedule_cleaning" && action.targetId) {
        const room = this.state.getRoom(action.targetId);
        const hasCleaning = this.state
          .getCleaningTasks()
          .some((t) => t.roomNumber === action.targetId && t.status !== "failed");
        if (!room?.clean && !hasCleaning) return false;
      }
      if (action.type === "assign_room" && action.targetId) {
        const booking = this.state.getBooking(action.targetId);
        if (
          booking &&
          booking.status !== "cancelled" &&
          booking.status !== "checked_out" &&
          !booking.assignedRoom
        ) {
          return false;
        }
      }
    }

    return true;
  }
}

