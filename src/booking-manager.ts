import { ApiError, HotelApiClient } from "./api-client.js";
import { HotelState } from "./hotel-state.js";
import { Logger } from "./logger.js";
import { Booking, ROOM_TYPE_RANK, Room, parseHotelTimeToMinutes } from "./types.js";

export interface RoomPreferences {
  stepFree: boolean;
  preferHighFloor: boolean;
  preferLowFloor: boolean;
  preferQuiet: boolean;
  minFloor?: number | undefined;
  maxFloor?: number | undefined;
  minRoomTypeRank: number;
  requestedRoomNumber?: string | undefined;
}

const FLOOR_WORD_TO_NUM: Record<string, number> = {
  "1": 1,
  "1st": 1,
  first: 1,
  "2": 2,
  "2nd": 2,
  second: 2,
  "3": 3,
  "3rd": 3,
  third: 3,
  "4": 4,
  "4th": 4,
  fourth: 4
};

function parseFloorToken(token: string | undefined): number | undefined {
  if (!token) return undefined;
  return FLOOR_WORD_TO_NUM[token.toLowerCase()];
}

export function extractRoomPreferences(booking: Booking): RoomPreferences {
  const comments = booking.comments.toLowerCase();
  const stepFree =
    booking.stepFree ||
    /\b(step[- ]?free|wheelchair|mobility|cannot use stairs|can't use stairs|no stairs|ground floor|floor 1|first floor)\b/i.test(
      comments
    );

  let minFloor: number | undefined;
  let maxFloor: number | undefined = stepFree ? 1 : undefined;

  if (!stepFree) {
    // Parse minimum floor constraints: "floor 3 or higher", "third floor or higher", "at least floor 3", "above floor 2"
    const minMatch1 =
      /\b(?:floor\s+(1|2|3|4)|(1st|2nd|3rd|4th|first|second|third|fourth)\s+floor)\s+or\s+(?:higher|above)\b/i.exec(
        comments
      );
    const minMatch2 =
      /\bat\s+least\s+(?:floor\s+(1|2|3|4)|(?:the\s+)?(1st|2nd|3rd|4th|first|second|third|fourth)\s+floor)\b/i.exec(
        comments
      );
    const aboveMatch =
      /\babove\s+(?:floor\s+(1|2|3)|(?:the\s+)?(1st|2nd|3rd|first|second|third)\s+floor)\b/i.exec(
        comments
      );

    const explicitMin =
      parseFloorToken(minMatch1?.[1] ?? minMatch1?.[2]) ??
      parseFloorToken(minMatch2?.[1] ?? minMatch2?.[2]);
    const aboveFloor = !/\b(?:nothing|not|no|never)\s+above\b/i.test(comments)
      ? parseFloorToken(aboveMatch?.[1] ?? aboveMatch?.[2])
      : undefined;

    if (explicitMin !== undefined) {
      minFloor = explicitMin;
    } else if (aboveFloor !== undefined) {
      minFloor = Math.min(4, aboveFloor + 1);
    }

    if (
      /\b(scared of heights|fear of heights|afraid of heights|heights|nothing above (?:the )?(?:second|2nd) floor|no higher than (?:the )?(?:second|2nd) floor|second floor or lower|2nd floor or lower|floor 2 or below)\b/i.test(
        comments
      )
    ) {
      maxFloor = 2;
    } else if (
      /\b(nothing above (?:the )?(?:third|3rd) floor|no higher than (?:the )?(?:third|3rd) floor)\b/i.test(
        comments
      )
    ) {
      maxFloor = 3;
    }
  }

  const preferHighFloor =
    !stepFree &&
    maxFloor === undefined &&
    /\b(high floor|upper floor|top floor|4th floor|fourth floor)\b/i.test(comments);
  const preferLowFloor =
    stepFree || /\b(low floor|lower floor|2nd floor|second floor)\b/i.test(comments);
  const preferQuiet = /\b(quiet|peaceful|away from elevator|away from lift|no noise)\b/i.test(
    comments
  );

  let minRoomTypeRank = ROOM_TYPE_RANK[booking.roomType];
  if (
    (booking.children ?? 0) > 0 ||
    (!/\bno\s+(?:children|kids)\b/i.test(comments) &&
      /\b(children|kids|family room|toddler|crib|cot)\b/i.test(comments))
  ) {
    minRoomTypeRank = Math.max(minRoomTypeRank, ROOM_TYPE_RANK.family);
  } else if (
    /\b(bigger bed|larger bed|king bed|queen bed|double bed|extra bed|larger room|bigger room|joining me|extra person|two people|2 people)\b/i.test(
      comments
    )
  ) {
    minRoomTypeRank = Math.max(minRoomTypeRank, ROOM_TYPE_RANK.double);
  }

  const roomMatch = /\broom\s*#?\s*([1-4]0[1-5])\b/i.exec(comments);

  return {
    stepFree,
    preferHighFloor,
    preferLowFloor,
    preferQuiet,
    ...(minFloor !== undefined ? { minFloor } : {}),
    ...(maxFloor !== undefined ? { maxFloor } : {}),
    minRoomTypeRank,
    ...(roomMatch?.[1] ? { requestedRoomNumber: roomMatch[1] } : {})
  };
}

export function isRoomSuitable(room: Room, booking: Booking): boolean {
  if (booking.status === "cancelled" || booking.status === "checked_out") {
    return false;
  }

  // Must be vacant, clean, and operational
  if (room.occupied) return false;
  if (!room.clean || room.cleaningInProgress) return false;
  if (room.needsRepair || room.repairInProgress || room.outOfOrder) return false;

  // Do not double-book a room already assigned to another active booking
  if (room.assignedBookingId && room.assignedBookingId !== booking.id) {
    return false;
  }

  const prefs = extractRoomPreferences(booking);

  // Never assign a smaller room than booked or required by comments
  if (ROOM_TYPE_RANK[room.type] < prefs.minRoomTypeRank) {
    return false;
  }

  // Step-free guests must be assigned to floor 1
  if (prefs.stepFree && room.floor !== 1) {
    return false;
  }

  // Minimum floor (e.g. "floor 3 or higher" -> minFloor = 3)
  if (prefs.minFloor !== undefined && room.floor < prefs.minFloor) {
    return false;
  }

  // Floor ceiling (e.g. fear of heights -> maxFloor = 2)
  if (prefs.maxFloor !== undefined && room.floor > prefs.maxFloor) {
    return false;
  }

  return true;
}

export function scoreRoomForBooking(room: Room, booking: Booking): number {
  let score = 0;
  const prefs = extractRoomPreferences(booking);

  // Prefer exact room type match so larger rooms are preserved for larger bookings
  const sizeDiff = ROOM_TYPE_RANK[room.type] - ROOM_TYPE_RANK[booking.roomType];
  score -= sizeDiff * 100;

  // Honor explicit room number request if suitable
  if (prefs.requestedRoomNumber && room.number === prefs.requestedRoomNumber) {
    score += 500;
  }

  // Floor preferences
  if (prefs.preferHighFloor) {
    score += room.floor * 15;
  } else if (prefs.preferLowFloor) {
    score += (5 - room.floor) * 15;
  }

  // Quiet preference: prefer rooms with 'quiet' feature, or higher floors / end units
  if (prefs.preferQuiet) {
    if (room.features.includes("quiet")) score += 40;
    const unit = Number.parseInt(room.number.slice(-1), 10);
    if (unit >= 3) score += 10;
    if (!prefs.stepFree) score += room.floor * 5;
  }

  // Preserve floor 1 rooms for step-free guests when booking does NOT require step-free
  if (!prefs.stepFree && room.floor === 1) {
    score -= 20;
  }

  return score;
}

export const PREASSIGN_WINDOW_MINUTES = 60;

export function shouldPreassignConfirmedBooking(
  booking: Booking,
  currentMinutes: number
): boolean {
  if (booking.status !== "confirmed") return false;
  if (booking.assignedRoom) return false;
  const checkinMinutes = parseHotelTimeToMinutes(booking.checkinTime);
  if (checkinMinutes === null) return true;
  return checkinMinutes - currentMinutes <= PREASSIGN_WINDOW_MINUTES;
}
export class BookingManager {
  private assignQueue: Promise<unknown> = Promise.resolve();
  private lastBookingsRefreshMs = 0;
  private readonly bookingsRefreshCooldownMs = 5000;

  constructor(
    private readonly state: HotelState,
    private readonly apiClient: HotelApiClient,
    private readonly logger: Logger
  ) {}

  findSuitableRooms(booking: Booking): Room[] {
    const activeAssignedRooms = new Set(
      this.state
        .getBookings()
        .filter(
          (b) =>
            b.id !== booking.id &&
            b.assignedRoom &&
            b.status !== "cancelled" &&
            b.status !== "checked_out"
        )
        .map((b) => b.assignedRoom!)
    );

    const rooms = this.state
      .getRooms()
      .filter((r) => !activeAssignedRooms.has(r.number) && isRoomSuitable(r, booking));
    rooms.sort((a, b) => {
      const diff = scoreRoomForBooking(b, booking) - scoreRoomForBooking(a, booking);
      if (diff !== 0) return diff;
      return a.number.localeCompare(b.number);
    });
    return rooms;
  }

  findBestRoom(booking: Booking): Room | null {
    return this.findSuitableRooms(booking)[0] ?? null;
  }

  async refreshRoomsSafe(): Promise<void> {
    try {
      const rooms = await this.apiClient.getRooms();
      if (rooms.length > 0) {
        this.state.reconcileRoomsFromApi(rooms);
      }
    } catch (err) {
      this.logger.warn("booking-manager", "Failed to refresh rooms before assignment", {
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  async assignRoomToBooking(bookingId: string): Promise<string | null> {
    const run = this.assignQueue.then(() => this.assignRoomToBookingInternal(bookingId));
    this.assignQueue = run.catch(() => {});
    return run;
  }

  /**
   * Re-evaluates an existing room assignment on booking.changed before check-in.
   * Keeps the existing room if still suitable; otherwise finds a replacement without
   * releasing the old room until the new assignment succeeds. Never moves checked-in guests.
   */
  async handleBookingChanged(bookingId: string): Promise<string | null> {
    const run = this.assignQueue.then(() => this.handleBookingChangedInternal(bookingId));
    this.assignQueue = run.catch(() => {});
    return run;
  }

  private async handleBookingChangedInternal(bookingId: string): Promise<string | null> {
    const booking = this.state.getBooking(bookingId);
    if (!booking) return null;

    if (booking.status === "cancelled" || booking.status === "checked_out") {
      return null;
    }

    // Never move a checked-in guest automatically
    if (booking.status === "checked_in") {
      return booking.assignedRoom;
    }

    if (!booking.assignedRoom) {
      return this.assignRoomToBookingInternal(bookingId);
    }

    const oldRoomNumber = booking.assignedRoom;
    const existingRoom = this.state.getRoom(oldRoomNumber);

    // Keep existing room if still suitable (never move unnecessarily)
    if (existingRoom && isRoomSuitable(existingRoom, booking)) {
      return oldRoomNumber;
    }

    // Existing room is no longer suitable: refresh rooms and look for a replacement
    await this.refreshRoomsSafe();
    const candidates = this.findSuitableRooms(booking).filter(
      (r) => r.number !== oldRoomNumber
    );

    if (candidates.length === 0) {
      this.logger.warn("booking-manager", "No suitable replacement room available; keeping existing assignment", {
        bookingId: booking.id,
        oldRoomNumber,
        roomType: booking.roomType,
        stepFree: extractRoomPreferences(booking).stepFree
      });
      return oldRoomNumber;
    }

    for (const candidate of candidates) {
      const freshRoom = this.state.getRoom(candidate.number);
      if (!freshRoom || !isRoomSuitable(freshRoom, booking)) {
        continue;
      }

      // Reserve replacement locally before async call; keep oldRoom reserved until POST /assign succeeds
      this.state.upsertRoom({
        ...freshRoom,
        assignedBookingId: booking.id
      });

      try {
        await this.apiClient.assignRoom(booking.id, freshRoom.number);

        // Replacement succeeded: now release old room and update booking
        const oldRoom = this.state.getRoom(oldRoomNumber);
        if (oldRoom && oldRoom.assignedBookingId === booking.id) {
          this.state.upsertRoom({
            ...oldRoom,
            assignedBookingId: null,
            occupied: false
          });
        }

        this.state.upsertBookingFromEvent(
          {
            ...booking,
            assignedRoom: freshRoom.number
          },
          booking.lastEventSeq
        );

        this.state.upsertRoom({
          ...freshRoom,
          assignedBookingId: booking.id,
          occupied: booking.status === "arrived"
        });

        this.logger.info("booking-manager", "Reassigned booking after requirement change", {
          bookingId: booking.id,
          oldRoomNumber,
          newRoomNumber: freshRoom.number,
          roomType: freshRoom.type,
          floor: freshRoom.floor
        });

        return freshRoom.number;
      } catch (err) {
        // Release failed replacement candidate; oldRoom remains intact
        this.state.upsertRoom({
          ...freshRoom,
          assignedBookingId: null
        });

        if (err instanceof ApiError && (err.statusCode === 409 || err.statusCode === 400)) {
          await this.refreshRoomsSafe();
          continue;
        }
        throw err;
      }
    }

    return oldRoomNumber;
  }

  async relocateBookingForNotice(
    bookingId: string,
    excludedRooms: Set<string>
  ): Promise<string | null> {
    const run = this.assignQueue.then(() =>
      this.relocateBookingForNoticeInternal(bookingId, excludedRooms)
    );
    this.assignQueue = run.catch(() => {});
    return run;
  }

  private async relocateBookingForNoticeInternal(
    bookingId: string,
    excludedRooms: Set<string>
  ): Promise<string | null> {
    const booking = this.state.getBooking(bookingId);
    if (!booking || booking.status === "cancelled" || booking.status === "checked_out") {
      return null;
    }

    const oldRoomNumber = booking.assignedRoom;
    await this.refreshRoomsSafe();

    const candidates = this.findSuitableRooms(booking).filter(
      (r) => !excludedRooms.has(r.number) && r.number !== oldRoomNumber
    );

    for (const candidate of candidates) {
      const freshRoom = this.state.getRoom(candidate.number);
      if (!freshRoom || !isRoomSuitable(freshRoom, booking)) {
        continue;
      }

      this.state.upsertRoom({
        ...freshRoom,
        assignedBookingId: booking.id
      });

      try {
        await this.apiClient.assignRoom(booking.id, freshRoom.number);

        if (oldRoomNumber) {
          const oldRoom = this.state.getRoom(oldRoomNumber);
          if (oldRoom) {
            this.state.upsertRoom({
              ...oldRoom,
              assignedBookingId: null,
              occupied: false
            });
          }
        }

        this.state.upsertBookingFromEvent(
          {
            ...booking,
            assignedRoom: freshRoom.number
          },
          booking.lastEventSeq
        );

        this.state.upsertRoom({
          ...freshRoom,
          assignedBookingId: booking.id,
          occupied: booking.status === "arrived" || booking.status === "checked_in"
        });

        this.logger.info("booking-manager", "Relocated guest for operational notice", {
          bookingId: booking.id,
          guestName: booking.guestName,
          fromRoom: oldRoomNumber,
          toRoom: freshRoom.number
        });

        return freshRoom.number;
      } catch (err) {
        this.state.upsertRoom({
          ...freshRoom,
          assignedBookingId: null
        });
        if (err instanceof ApiError && (err.statusCode === 409 || err.statusCode === 400)) {
          await this.refreshRoomsSafe();
          continue;
        }
        throw err;
      }
    }

    return null;
  }

  private async assignRoomToBookingInternal(bookingId: string): Promise<string | null> {
    let booking = this.state.getBooking(bookingId);
    if (!booking) return null;

    if (booking.status === "cancelled" || booking.status === "checked_out") {
      return null;
    }

    // Strict assignment protection: never move an already assigned guest
    if (booking.assignedRoom) {
      return booking.assignedRoom;
    }

    // If booking came from a minimal event without guestName/comments/roomType, enrich from GET /bookings
    // with a cooldown so repeated polling ticks never hammer GET /bookings in a tight loop
    if (
      booking.guestName === "Guest" ||
      !booking.comments ||
      booking.hasExplicitRoomType === false
    ) {
      const nowMs = Date.now();
      if (nowMs - this.lastBookingsRefreshMs >= this.bookingsRefreshCooldownMs) {
        this.lastBookingsRefreshMs = nowMs;
        try {
          const apiBookings = await this.apiClient.getBookings();
          if (apiBookings.length > 0) {
            this.state.reconcileBookingsFromApi(apiBookings);
            booking = this.state.getBooking(bookingId) ?? booking;
          }
        } catch {
          // Proceed with local booking if GET /bookings is unavailable
        }
      }
    }

    // Do not silently treat missing room requirements as a confirmed single-room booking
    let isLastResortFallback = false;
    if (booking.hasExplicitRoomType === false && booking.guestName === "Guest") {
      const waitElapsed =
        booking.arrivedAtMinutes !== null
          ? this.state.getHotelMinutes() - booking.arrivedAtMinutes
          : 0;
      if (waitElapsed < 25) {
        this.logger.warn(
          "booking-manager",
          "Deferring room assignment until booking metadata is available",
          { bookingId: booking.id, waitElapsed }
        );
        return null;
      }
      isLastResortFallback = true;
    }

    // Refresh room availability from GET /rooms before every assignment
    await this.refreshRoomsSafe();

    const candidates = this.findSuitableRooms(booking);
    if (isLastResortFallback && candidates.length > 1) {
      const prefs = extractRoomPreferences(booking);
      candidates.sort((a, b) => {
        // Prefer floor 1 first ONLY when no explicit minFloor prevents it
        if (prefs.minFloor === undefined) {
          const aFloor1 = a.floor === 1 ? 1 : 0;
          const bFloor1 = b.floor === 1 ? 1 : 0;
          if (bFloor1 !== aFloor1) return bFloor1 - aFloor1;
        }
        // Within eligible rooms, prefer the largest suitable room
        const sizeDiff = ROOM_TYPE_RANK[b.type] - ROOM_TYPE_RANK[a.type];
        if (sizeDiff !== 0) return sizeDiff;
        return a.number.localeCompare(b.number);
      });
    }
    if (candidates.length === 0) {
      this.logger.warn("booking-manager", "No suitable room currently available", {
        bookingId: booking.id,
        guestName: booking.guestName,
        roomType: booking.roomType,
        stepFree: extractRoomPreferences(booking).stepFree
      });
      return null;
    }

    for (const candidate of candidates) {
      // Recheck availability immediately before POST /assign
      const freshRoom = this.state.getRoom(candidate.number);
      if (!freshRoom || !isRoomSuitable(freshRoom, booking)) {
        continue;
      }

      // Reserve locally before async call to prevent concurrent double-assignment
      this.state.upsertRoom({
        ...freshRoom,
        assignedBookingId: booking.id
      });

      try {
        await this.apiClient.assignRoom(booking.id, freshRoom.number);

        this.state.upsertBookingFromEvent(
          {
            ...booking,
            assignedRoom: freshRoom.number
          },
          booking.lastEventSeq
        );

        this.state.upsertRoom({
          ...freshRoom,
          assignedBookingId: booking.id,
          occupied: booking.status === "arrived" || booking.status === "checked_in"
        });

        this.logger.info("booking-manager", "Assigned room to booking", {
          bookingId: booking.id,
          guestName: booking.guestName,
          roomNumber: freshRoom.number,
          roomType: freshRoom.type,
          floor: freshRoom.floor
        });

        return freshRoom.number;
      } catch (err) {
        // Release local reservation on failure
        this.state.upsertRoom({
          ...freshRoom,
          assignedBookingId: null
        });

        if (err instanceof ApiError && (err.statusCode === 409 || err.statusCode === 400)) {
          this.logger.warn("booking-manager", "Room rejected by API, refreshing and trying next candidate", {
            bookingId: booking.id,
            roomNumber: freshRoom.number,
            statusCode: err.statusCode
          });
          await this.refreshRoomsSafe();
          continue;
        }
        throw err;
      }
    }

    return null;
  }

  /**
   * Prioritizes already-waiting arrived guests (within 30m window), then confirmed bookings.
   */
  async processPendingArrivals(currentMinutes: number): Promise<void> {
    const bookings = this.state.getBookings().filter(
      (b) => b.status !== "cancelled" && b.status !== "checked_out" && !b.assignedRoom
    );

    const waiting = bookings
      .filter((b) => b.status === "arrived")
      .sort((a, b) => (a.arrivedAtMinutes ?? currentMinutes) - (b.arrivedAtMinutes ?? currentMinutes));

    for (const booking of waiting) {
      const arrivedAt = booking.arrivedAtMinutes ?? currentMinutes;
      const waitElapsed = currentMinutes - arrivedAt;
      if (waitElapsed <= 30) {
        await this.assignRoomToBooking(booking.id);
      } else {
        this.logger.error("booking-manager", "Guest waiting period (30m) exceeded without room", {
          bookingId: booking.id,
          guestName: booking.guestName,
          waitElapsed
        });
      }
    }

    // Prioritize waiting arrived guests first, then confirmed bookings within the pre-assign window
    const confirmed = bookings
      .filter((b) => shouldPreassignConfirmedBooking(b, currentMinutes))
      .sort((a, b) => {
        const aTime = parseHotelTimeToMinutes(a.checkinTime) ?? currentMinutes;
        const bTime = parseHotelTimeToMinutes(b.checkinTime) ?? currentMinutes;
        return aTime - bTime;
      });
    for (const booking of confirmed) {
      await this.assignRoomToBooking(booking.id);
    }
  }

  handleCancellation(bookingId: string): void {
    const booking = this.state.getBooking(bookingId);
    if (!booking) return;

    if (booking.assignedRoom) {
      const room = this.state.getRoom(booking.assignedRoom);
      if (room && room.assignedBookingId === booking.id) {
        this.state.upsertRoom({
          ...room,
          assignedBookingId: null,
          occupied: false
        });
      }
    }

    this.state.upsertBookingFromEvent(
      {
        ...booking,
        status: "cancelled",
        assignedRoom: null
      },
      booking.lastEventSeq + 1
    );

    this.logger.info("booking-manager", "Processed booking cancellation", {
      bookingId: booking.id
    });
  }
}

