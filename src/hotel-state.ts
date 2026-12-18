import fs from "node:fs";
import path from "node:path";
import {
  Booking,
  CleaningTask,
  DeadlineItem,
  GuestMessage,
  HotelEvent,
  OperationalNotice,
  PersistedHotelState,
  RepairTask,
  Room,
  StaffMember,
  deriveFloorFromNumber,
  deriveRoomTypeFromNumber,
  formatMinutesToHotelTime,
  parseHotelTimeToMinutes
} from "./types.js";

const MAX_PROCESSED_EVENT_IDS = 5000;

export function createDefaultRooms(): Record<string, Room> {
  const rooms: Record<string, Room> = {};
  for (let floor = 1; floor <= 4; floor++) {
    for (let unit = 1; unit <= 5; unit++) {
      const number = `${floor}0${unit}`;
      rooms[number] = {
        number,
        floor,
        type: deriveRoomTypeFromNumber(number),
        occupied: false,
        clean: true,
        cleaningInProgress: false,
        needsRepair: false,
        repairInProgress: false,
        outOfOrder: false,
        assignedBookingId: null,
        features: floor === 1 ? ["step_free"] : []
      };
    }
  }
  return rooms;
}

export function createDefaultStaff(): Record<string, StaffMember> {
  return {
    "cleaner-1": {
      id: "cleaner-1",
      role: "cleaner",
      busyUntilMinutes: 0,
      currentTaskId: null
    },
    "cleaner-2": {
      id: "cleaner-2",
      role: "cleaner",
      busyUntilMinutes: 0,
      currentTaskId: null
    },
    "technician-1": {
      id: "technician-1",
      role: "technician",
      busyUntilMinutes: 0,
      currentTaskId: null
    }
  };
}

export class HotelState {
  private state: PersistedHotelState;
  private processedEventSet: Set<string>;
  private readonly stateFilePath: string | null;

  constructor(stateFilePath: string | null = "./data/hotel-state.json") {
    this.stateFilePath = stateFilePath;
    this.state = {
      version: 1,
      lastEventId: null,
      lastEventSeq: 0,
      processedEventIds: [],
      hotelTime: "06:00",
      hotelMinutes: 360,
      dayStarted: false,
      dayEnded: false,
      rooms: createDefaultRooms(),
      bookings: {},
      messages: {},
      cleaningTasks: {},
      repairTasks: {},
      notices: {},
      staff: createDefaultStaff(),
      escalations: []
    };
    this.processedEventSet = new Set();
  }

  load(): boolean {
    if (!this.stateFilePath || !fs.existsSync(this.stateFilePath)) {
      return false;
    }

    try {
      const raw = fs.readFileSync(this.stateFilePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedHotelState;
      if (parsed && parsed.version === 1 && parsed.rooms && parsed.bookings) {
        // Purge any invalid empty-room entries from earlier runs
        delete parsed.rooms[""];
        for (const [taskId, task] of Object.entries(parsed.cleaningTasks ?? {})) {
          if (!task.roomNumber || !/^[1-4]0[1-5]$/.test(task.roomNumber)) {
            delete parsed.cleaningTasks[taskId];
          }
        }
        this.state = parsed;
        this.processedEventSet = new Set(parsed.processedEventIds ?? []);
        return true;
      }
    } catch {
      // Corrupt state file: start fresh rather than crashing
    }
    return false;
  }

  save(): void {
    if (!this.stateFilePath) return;
    const dir = path.dirname(this.stateFilePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.stateFilePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), "utf8");
    fs.renameSync(tmpPath, this.stateFilePath);
  }

  getSnapshot(): PersistedHotelState {
    return this.state;
  }

  getLastEventId(): string | null {
    return this.state.lastEventId;
  }

  getHotelTime(): string {
    return this.state.hotelTime;
  }

  getHotelMinutes(): number {
    return this.state.hotelMinutes;
  }

  updateHotelTime(hotelTime: string, hotelMinutes: number, dayStarted: boolean, dayEnded: boolean): void {
    this.state.hotelTime = hotelTime;
    this.state.hotelMinutes = hotelMinutes;
    this.state.dayStarted = dayStarted;
    this.state.dayEnded = dayEnded;
  }

  hasProcessedEvent(eventId: string): boolean {
    return this.processedEventSet.has(eventId);
  }

  markEventProcessed(event: HotelEvent): void {
    if (!this.processedEventSet.has(event.id)) {
      this.processedEventSet.add(event.id);
      this.state.processedEventIds.push(event.id);
      if (this.state.processedEventIds.length > MAX_PROCESSED_EVENT_IDS) {
        const removed = this.state.processedEventIds.shift();
        if (removed) {
          this.processedEventSet.delete(removed);
        }
      }
    }

    this.state.lastEventId = event.id;
    if (event.seq > this.state.lastEventSeq) {
      this.state.lastEventSeq = event.seq;
    }

    const evtMinutes = parseHotelTimeToMinutes(event.hotelTime);
    if (evtMinutes !== null && evtMinutes > this.state.hotelMinutes) {
      this.state.hotelMinutes = evtMinutes;
      this.state.hotelTime = formatMinutesToHotelTime(evtMinutes);
    }
  }

  getRooms(): Room[] {
    return Object.values(this.state.rooms);
  }

  getRoom(roomNumber: string): Room | undefined {
    return this.state.rooms[roomNumber];
  }

  upsertRoom(room: Room): void {
    const num = room.number.trim();
    if (!num || !/^[1-4]0[1-5]$/.test(num)) {
      return;
    }
    const existing = this.state.rooms[num];
    this.state.rooms[num] = {
      ...existing,
      ...room,
      number: num,
      floor: room.floor || deriveFloorFromNumber(num),
      type: room.type || deriveRoomTypeFromNumber(num)
    };
  }

  reconcileRoomsFromApi(apiRooms: Room[]): void {
    for (const apiRoom of apiRooms) {
      if (!apiRoom.number || !/^[1-4]0[1-5]$/.test(apiRoom.number)) {
        continue;
      }
      const existing = this.state.rooms[apiRoom.number];
      if (!existing) {
        this.state.rooms[apiRoom.number] = apiRoom;
        continue;
      }

      const existingBookingForRoom = existing.assignedBookingId
        ? this.state.bookings[existing.assignedBookingId]
        : undefined;
      const localReservationActive =
        existingBookingForRoom !== undefined &&
        existingBookingForRoom.status !== "checked_out" &&
        existingBookingForRoom.status !== "cancelled";

      this.state.rooms[apiRoom.number] = {
        ...existing,
        occupied: apiRoom.occupied,
        clean: apiRoom.clean,
        cleaningInProgress: apiRoom.cleaningInProgress || (!apiRoom.clean && existing.cleaningInProgress),
        needsRepair: apiRoom.needsRepair || existing.needsRepair,
        repairInProgress: apiRoom.repairInProgress || existing.repairInProgress,
        outOfOrder: apiRoom.outOfOrder || existing.outOfOrder,
        assignedBookingId: apiRoom.occupied
          ? (apiRoom.assignedBookingId ?? existing.assignedBookingId)
          : localReservationActive
            ? existing.assignedBookingId
            : (apiRoom.assignedBookingId ?? null),
        features: apiRoom.features.length > 0 ? apiRoom.features : existing.features
      };
    }
  }

  getBookings(): Booking[] {
    return Object.values(this.state.bookings);
  }

  getBooking(bookingId: string): Booking | undefined {
    return this.state.bookings[bookingId];
  }

  upsertBookingFromEvent(booking: Booking, eventSeq: number): void {
    const existing = this.state.bookings[booking.id];
    if (existing && eventSeq < existing.lastEventSeq) {
      return;
    }

    this.state.bookings[booking.id] = {
      ...existing,
      ...booking,
      guestName:
        booking.guestName === "Guest" && existing?.guestName
          ? existing.guestName
          : booking.guestName,
      roomType:
        booking.hasExplicitRoomType === false && existing?.hasExplicitRoomType
          ? existing.roomType
          : booking.roomType,
      hasExplicitRoomType:
        booking.hasExplicitRoomType ?? existing?.hasExplicitRoomType,
      comments: booking.comments || existing?.comments || "",
      stepFree: booking.stepFree || Boolean(existing?.stepFree),
      children: booking.children ?? existing?.children,
      assignedRoom:
        booking.status === "cancelled"
          ? null
          : (booking.assignedRoom ?? existing?.assignedRoom ?? null),
      arrivedAtMinutes: booking.arrivedAtMinutes ?? existing?.arrivedAtMinutes ?? null,
      lastEventSeq: Math.max(eventSeq, existing?.lastEventSeq ?? 0),
      updatedAtMs: Date.now()
    };
  }

  /**
   * Reconcile bookings from GET /bookings, which can be stale.
   * Newer event-driven state and valid local room assignments always take priority.
   */
  reconcileBookingsFromApi(apiBookings: Booking[]): void {
    const STATUS_ORDER: Record<Booking["status"], number> = {
      pending: 1,
      confirmed: 2,
      arrived: 3,
      checked_in: 4,
      checked_out: 5,
      cancelled: 6
    };

    for (const apiBooking of apiBookings) {
      const existing = this.state.bookings[apiBooking.id];
      if (!existing) {
        this.state.bookings[apiBooking.id] = apiBooking;
        continue;
      }

      // Preserve valid local assignedRoom unless booking is cancelled
      const isCancelled =
        apiBooking.status === "cancelled" || existing.status === "cancelled";
      if (isCancelled && existing.assignedRoom) {
        const room = this.state.rooms[existing.assignedRoom];
        if (room && room.assignedBookingId === existing.id) {
          room.assignedBookingId = null;
          room.occupied = false;
        }
      }

      const preservedRoom = isCancelled
        ? null
        : (existing.assignedRoom ?? apiBooking.assignedRoom ?? null);

      // If we have processed events for this booking, keep event-driven status & room,
      // while enriching missing metadata (guestName, roomType, stepFree, comments) from GET /bookings
      if (existing.lastEventSeq > 0) {
        const enrichedRoomType =
          (existing.hasExplicitRoomType === false || existing.guestName === "Guest") &&
          apiBooking.hasExplicitRoomType !== false
            ? apiBooking.roomType
            : existing.roomType;
        this.state.bookings[apiBooking.id] = {
          ...existing,
          guestName: existing.guestName === "Guest" ? apiBooking.guestName : existing.guestName,
          roomType: enrichedRoomType,
          hasExplicitRoomType:
            existing.hasExplicitRoomType || apiBooking.hasExplicitRoomType,
          children: existing.children ?? apiBooking.children,
          assignedRoom: preservedRoom,
          comments: existing.comments || apiBooking.comments,
          stepFree: existing.stepFree || apiBooking.stepFree,
          checkinTime: existing.checkinTime ?? apiBooking.checkinTime,
          checkoutTime: existing.checkoutTime ?? apiBooking.checkoutTime
        };
        continue;
      }

      // Even when lastEventSeq === 0, never erase a valid local assignment or downgrade status
      const nextStatus =
        STATUS_ORDER[apiBooking.status] >= STATUS_ORDER[existing.status]
          ? apiBooking.status
          : existing.status;

      this.state.bookings[apiBooking.id] = {
        ...existing,
        ...apiBooking,
        status: nextStatus,
        assignedRoom: preservedRoom,
        arrivedAtMinutes: existing.arrivedAtMinutes ?? apiBooking.arrivedAtMinutes,
        stepFree: existing.stepFree || apiBooking.stepFree,
        comments: existing.comments || apiBooking.comments,
        lastEventSeq: existing.lastEventSeq
      };
    }
  }

  getMessage(messageId: string): GuestMessage | undefined {
    return this.state.messages[messageId];
  }

  getMessages(): GuestMessage[] {
    return Object.values(this.state.messages);
  }

  upsertMessage(message: GuestMessage): void {
    this.state.messages[message.id] = message;
  }

  getCleaningTasks(): CleaningTask[] {
    return Object.values(this.state.cleaningTasks);
  }

  upsertCleaningTask(task: CleaningTask): void {
    this.state.cleaningTasks[task.id] = task;
  }

  getRepairTasks(): RepairTask[] {
    return Object.values(this.state.repairTasks);
  }

  upsertRepairTask(task: RepairTask): void {
    this.state.repairTasks[task.id] = task;
  }

  getNotices(): OperationalNotice[] {
    return Object.values(this.state.notices);
  }

  getNotice(noticeId: string): OperationalNotice | undefined {
    return this.state.notices[noticeId];
  }

  upsertNotice(notice: OperationalNotice): void {
    this.state.notices[notice.id] = notice;
  }

  getStaff(): StaffMember[] {
    return Object.values(this.state.staff);
  }

  getStaffMember(staffId: string): StaffMember | undefined {
    return this.state.staff[staffId];
  }

  upsertStaffMember(staff: StaffMember): void {
    this.state.staff[staff.id] = staff;
  }

  recordEscalation(
    sourceType: "message" | "repair" | "notice",
    sourceId: string,
    reason: string,
    hotelMinutes: number
  ): void {
    const alreadyRecorded = this.state.escalations.some(
      (e) => e.sourceType === sourceType && e.sourceId === sourceId
    );
    if (!alreadyRecorded) {
      this.state.escalations.push({
        id: `esc-${sourceType}-${sourceId}`,
        sourceType,
        sourceId,
        reason,
        hotelMinutes
      });
    }
  }

  getEscalations() {
    return this.state.escalations;
  }

  getOutstandingDeadlines(): DeadlineItem[] {
    const items: DeadlineItem[] = [];

    for (const booking of this.getBookings()) {
      if (
        booking.status === "arrived" &&
        !booking.assignedRoom &&
        booking.arrivedAtMinutes !== null
      ) {
        items.push({
          id: `wait-${booking.id}`,
          kind: "allocation_wait",
          targetId: booking.id,
          description: `Assign room for arrived guest ${booking.guestName}`,
          dueMinutes: booking.arrivedAtMinutes + 30,
          priority: "critical"
        });
      }
    }

    for (const task of this.getCleaningTasks()) {
      if (task.status !== "completed" && task.status !== "failed") {
        items.push({
          id: task.id,
          kind: "cleaning",
          targetId: task.roomNumber,
          description: `Clean room ${task.roomNumber} (${task.cleanerId})`,
          dueMinutes: task.deadlineMinutes,
          priority: "normal"
        });
      }
    }

    for (const task of this.getRepairTasks()) {
      if (task.status !== "completed" && task.status !== "failed") {
        items.push({
          id: task.id,
          kind: "repair",
          targetId: task.roomNumber,
          description: `Repair room ${task.roomNumber}: ${task.description}`,
          dueMinutes: task.deadlineMinutes,
          priority: task.safetyRelated ? "critical" : "high"
        });
      }
    }

    for (const msg of this.getMessages()) {
      if (!msg.replied) {
        items.push({
          id: msg.id,
          kind: "message_reply",
          targetId: msg.id,
          description: `Reply to message from ${msg.guestName ?? msg.bookingId ?? "guest"}`,
          dueMinutes: msg.deadlineMinutes,
          priority: msg.topics.includes("safety") ? "critical" : "high"
        });
      }
    }

    for (const notice of this.getNotices()) {
      if (notice.status !== "completed" && notice.deadlineMinutes !== null) {
        items.push({
          id: notice.id,
          kind: "notice",
          targetId: notice.id,
          description: `Notice: ${notice.title}`,
          dueMinutes: notice.deadlineMinutes,
          priority: "critical"
        });
      }
    }

    return items.sort((a, b) => a.dueMinutes - b.dueMinutes);
  }
}
