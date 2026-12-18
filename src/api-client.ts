import { z } from "zod";
import { Logger } from "./logger.js";
import {
  Booking,
  BookingStatus,
  HotelEvent,
  HotelStatus,
  MessageTopic,
  Room,
  RoomType,
  deriveFloorFromNumber,
  deriveRoomTypeFromNumber,
  formatMinutesToHotelTime,
  parseHotelTimeToMinutes
} from "./types.js";

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly responseBody?: string
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface ApiClientOptions {
  baseUrl: string;
  apiKey: string;
  requestsPerSecond?: number;
  maxRetries?: number;
  baseRetryDelayMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  logger?: Logger;
}

const RawStatusSchema = z.record(z.unknown());
const RawEventsResponseSchema = z.union([
  z.array(z.record(z.unknown())),
  z.object({
    events: z.array(z.record(z.unknown())).optional(),
    data: z.array(z.record(z.unknown())).optional()
  })
]);
const RawListResponseSchema = z.union([
  z.array(z.record(z.unknown())),
  z.object({
    rooms: z.array(z.record(z.unknown())).optional(),
    bookings: z.array(z.record(z.unknown())).optional(),
    data: z.array(z.record(z.unknown())).optional()
  })
]);

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class HotelApiClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly requestsPerSecond: number;
  private readonly maxRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepImpl: (ms: number) => Promise<void>;
  private readonly logger: Logger | undefined;

  private requestTimestamps: number[] = [];
  private rateLimitQueue: Promise<void> = Promise.resolve();

  constructor(options: ApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.requestsPerSecond = Math.min(5, Math.max(1, options.requestsPerSecond ?? 5));
    this.maxRetries = options.maxRetries ?? 3;
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? 300;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.sleepImpl = options.sleepImpl ?? defaultSleep;
    this.logger = options.logger;
  }

  private async acquireRateLimitSlot(): Promise<void> {
    const previous = this.rateLimitQueue;
    let release!: () => void;
    this.rateLimitQueue = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      while (true) {
        const now = Date.now();
        this.requestTimestamps = this.requestTimestamps.filter((ts) => now - ts < 1000);
        if (this.requestTimestamps.length < this.requestsPerSecond) {
          this.requestTimestamps.push(now);
          return;
        }
        const oldest = this.requestTimestamps[0] ?? now;
        const waitMs = Math.max(10, 1000 - (now - oldest) + 5);
        await this.sleepImpl(waitMs);
      }
    } finally {
      release();
    }
  }

  private isRetryableStatus(status: number): boolean {
    return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
  }

  async request<T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown
  ): Promise<T> {
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    const url = `${this.baseUrl}${normalizedPath}`;

    const effectiveMaxRetries = method === "GET" ? Math.max(this.maxRetries, 4) : this.maxRetries;
    let lastError: unknown;

    for (let attempt = 0; attempt <= effectiveMaxRetries; attempt++) {
      await this.acquireRateLimitSlot();

      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: "application/json"
        };

        const init: RequestInit = {
          method,
          headers
        };

        if (body !== undefined) {
          headers["Content-Type"] = "application/json";
          init.body = JSON.stringify(body);
        }

        const response = await this.fetchImpl(url, init);
        const text = await response.text();

        if (!response.ok) {
          if (this.isRetryableStatus(response.status) && attempt < effectiveMaxRetries) {
            const retryAfterHeader = response.headers?.get?.("Retry-After");
            const retryAfterSec = retryAfterHeader ? Number.parseFloat(retryAfterHeader) : NaN;
            const delayMs = !Number.isNaN(retryAfterSec)
              ? Math.max(50, Math.min(5000, retryAfterSec * 1000))
              : Math.min(5000, this.baseRetryDelayMs * Math.pow(2, attempt));

            this.logger?.warn("api-client", "Retryable HTTP error, backing off", {
              method,
              path: normalizedPath,
              status: response.status,
              attempt: attempt + 1,
              delayMs
            });
            await this.sleepImpl(delayMs);
            continue;
          }

          throw new ApiError(
            `HTTP ${response.status} for ${method} ${normalizedPath}`,
            response.status,
            text
          );
        }

        if (!text.trim()) {
          return {} as T;
        }

        return JSON.parse(text) as T;
      } catch (err) {
        if (err instanceof ApiError && !this.isRetryableStatus(err.statusCode)) {
          throw err;
        }

        lastError = err;
        if (attempt < effectiveMaxRetries) {
          const delayMs = Math.min(5000, this.baseRetryDelayMs * Math.pow(2, attempt));
          this.logger?.warn("api-client", "Request failed, retrying", {
            method,
            path: normalizedPath,
            attempt: attempt + 1,
            delayMs,
            error: err instanceof Error ? err.message : String(err)
          });
          await this.sleepImpl(delayMs);
          continue;
        }
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  async getStatus(): Promise<HotelStatus> {
    const raw = RawStatusSchema.parse(await this.request<unknown>("GET", "/status"));
    const timeStr =
      stringOrUndefined(raw.hotel_time) ??
      stringOrUndefined(raw.current_time) ??
      stringOrUndefined(raw.time) ??
      "06:00";
    const parsedMinutes =
      typeof raw.hotel_minutes === "number"
        ? raw.hotel_minutes
        : parseHotelTimeToMinutes(timeStr) ?? 360;

    const statusStr = stringOrUndefined(raw.status)?.toLowerCase() ?? "";
    const dayStarted =
      booleanOrUndefined(raw.day_started) ??
      booleanOrUndefined(raw.started) ??
      (statusStr === "running" || statusStr === "active" || parsedMinutes >= 360);
    const dayEnded =
      booleanOrUndefined(raw.day_ended) ??
      booleanOrUndefined(raw.ended) ??
      (statusStr === "ended" || statusStr === "completed" || parsedMinutes >= 1320);

    return {
      hotelTime: formatMinutesToHotelTime(parsedMinutes),
      hotelMinutes: parsedMinutes,
      dayStarted,
      dayEnded,
      raw
    };
  }

  async getEvents(afterEventId?: string | null): Promise<HotelEvent[]> {
    const query = afterEventId ? `?after=${encodeURIComponent(afterEventId)}` : "";
    const raw = RawEventsResponseSchema.parse(
      await this.request<unknown>("GET", `/events${query}`)
    );

    const list = Array.isArray(raw) ? raw : (raw.events ?? raw.data ?? []);
    return list.map((item, index) => normalizeEvent(item, index));
  }

  async getRooms(): Promise<Room[]> {
    const raw = RawListResponseSchema.parse(await this.request<unknown>("GET", "/rooms"));
    const list = Array.isArray(raw) ? raw : (raw.rooms ?? raw.data ?? []);
    return list.map(normalizeRoom).filter((r): r is Room => r !== null);
  }

  async getBookings(): Promise<Booking[]> {
    const raw = RawListResponseSchema.parse(await this.request<unknown>("GET", "/bookings"));
    const list = Array.isArray(raw) ? raw : (raw.bookings ?? raw.data ?? []);
    return list.map(normalizeBooking);
  }

  async assignRoom(bookingId: string, roomNumber: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("POST", "/assign", {
      booking_id: bookingId,
      room: roomNumber
    });
  }

  async dispatchCleaning(roomNumber: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("POST", "/clean", {
      room: roomNumber
    });
  }

  async dispatchRepair(roomNumber: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("POST", "/repair", {
      room: roomNumber
    });
  }

  async replyToMessage(
    messageId: string,
    text: string,
    topics: MessageTopic[],
    escalate: boolean
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("POST", "/reply", {
      message_id: messageId,
      text,
      topics,
      escalate
    });
  }
}

function stringOrUndefined(val: unknown): string | undefined {
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

function stringOrNumberAsString(val: unknown): string | undefined {
  if (typeof val === "string" && val.trim().length > 0) return val.trim();
  if (typeof val === "number" && Number.isFinite(val)) return String(val);
  return undefined;
}

function booleanOrUndefined(val: unknown): boolean | undefined {
  return typeof val === "boolean" ? val : undefined;
}

export function normalizeEvent(raw: Record<string, unknown>, fallbackIndex: number): HotelEvent {
  const id = String(raw.id ?? raw.event_id ?? `evt-${fallbackIndex}`);
  const seq =
    typeof raw.seq === "number"
      ? raw.seq
      : typeof raw.sequence === "number"
        ? raw.sequence
        : Number.parseInt(id.replace(/\D/g, ""), 10) || fallbackIndex + 1;

  const type = String(raw.type ?? raw.event_type ?? "unknown");
  const hotelTime =
    stringOrUndefined(raw.hotel_time) ??
    stringOrUndefined(raw.time) ??
    stringOrUndefined(raw.timestamp);

  const payload =
    raw.payload && typeof raw.payload === "object" && !Array.isArray(raw.payload)
      ? (raw.payload as Record<string, unknown>)
      : raw.data && typeof raw.data === "object" && !Array.isArray(raw.data)
        ? (raw.data as Record<string, unknown>)
        : raw;

  return {
    id,
    seq,
    type,
    hotelTime,
    timestamp: stringOrUndefined(raw.timestamp),
    payload
  };
}

export function normalizeRoom(raw: Record<string, unknown>): Room | null {
  const rawNumber = raw.room ?? raw.number ?? raw.room_number ?? raw.id;
  const number =
    typeof rawNumber === "string" || typeof rawNumber === "number"
      ? String(rawNumber).trim()
      : "";
  if (!number || !/^[1-4]0[1-5]$/.test(number)) {
    return null;
  }

  const floor =
    typeof raw.floor === "number" ? raw.floor : deriveFloorFromNumber(number);
  const rawType = stringOrUndefined(raw.type ?? raw.room_type)?.toLowerCase();
  const type: RoomType =
    rawType === "single" || rawType === "double" || rawType === "family"
      ? rawType
      : deriveRoomTypeFromNumber(number);

  const statusStr = stringOrUndefined(raw.status)?.toLowerCase();
  const assignedBookingId =
    stringOrUndefined(raw.assigned_booking_id) ??
    stringOrUndefined(raw.current_booking_id) ??
    stringOrUndefined(raw.booking_id) ??
    null;

  const occupied =
    booleanOrUndefined(raw.occupied) ??
    booleanOrUndefined(raw.is_occupied) ??
    (statusStr === "occupied" ||
      statusStr === "checked_in" ||
      Boolean(stringOrUndefined(raw.guest_name)) ||
      assignedBookingId !== null);

  const dirtyFlag = booleanOrUndefined(raw.dirty) ?? booleanOrUndefined(raw.is_dirty);
  const clean =
    booleanOrUndefined(raw.clean) ??
    booleanOrUndefined(raw.is_clean) ??
    (dirtyFlag !== undefined ? !dirtyFlag : undefined) ??
    (typeof raw.cleanliness === "string"
      ? raw.cleanliness.toLowerCase() === "clean"
      : undefined) ??
    (statusStr === "dirty" || statusStr === "needs_cleaning" || statusStr === "cleaning"
      ? false
      : true);

  const cleaningInProgress =
    booleanOrUndefined(raw.cleaning_in_progress) ?? statusStr === "cleaning";
  const needsRepair =
    booleanOrUndefined(raw.needs_repair) ??
    (statusStr === "needs_repair" || statusStr === "broken");
  const repairInProgress =
    booleanOrUndefined(raw.repair_in_progress) ?? statusStr === "under_repair";
  const outOfOrder =
    booleanOrUndefined(raw.out_of_order) ?? statusStr === "out_of_order";

  const features = Array.isArray(raw.features)
    ? raw.features.filter((f): f is string => typeof f === "string")
    : [];

  return {
    number,
    floor,
    type,
    occupied,
    clean,
    cleaningInProgress,
    needsRepair,
    repairInProgress,
    outOfOrder,
    assignedBookingId,
    features,
    ...(stringOrUndefined(raw.notes) ? { notes: stringOrUndefined(raw.notes) } : {})
  };
}

export function normalizeBooking(raw: Record<string, unknown>): Booking {
  const nestedBooking =
    raw.booking && typeof raw.booking === "object" && !Array.isArray(raw.booking)
      ? (raw.booking as Record<string, unknown>)
      : undefined;
  const merged = nestedBooking ? { ...nestedBooking, ...raw } : raw;

  const nestedGuest =
    merged.guest && typeof merged.guest === "object" && !Array.isArray(merged.guest)
      ? (merged.guest as Record<string, unknown>)
      : undefined;

  const id = String(merged.id ?? merged.booking_id ?? "");
  const guestName =
    stringOrUndefined(merged.guest_name ?? merged.guestName) ??
    (typeof merged.guest === "string" ? stringOrUndefined(merged.guest) : undefined) ??
    (nestedGuest
      ? stringOrUndefined(nestedGuest.name ?? nestedGuest.full_name ?? nestedGuest.guest_name)
      : undefined) ??
    stringOrUndefined(merged.name) ??
    "Guest";

  const rawType = stringOrUndefined(
    merged.room_type ?? merged.roomType ?? merged.requested_room_type ?? merged.type
  )?.toLowerCase();
  const hasExplicitRoomType =
    rawType === "single" || rawType === "double" || rawType === "family";
  const roomType: RoomType = hasExplicitRoomType ? rawType : "single";

  const rawStatus = stringOrUndefined(merged.status)?.toLowerCase();
  let status: BookingStatus = "confirmed";
  if (rawStatus === "pending") status = "pending";
  else if (rawStatus === "confirmed") status = "confirmed";
  else if (rawStatus === "arrived" || rawStatus === "waiting") status = "arrived";
  else if (rawStatus === "checked_in" || rawStatus === "checked-in") status = "checked_in";
  else if (rawStatus === "checked_out" || rawStatus === "checked-out") status = "checked_out";
  else if (rawStatus === "cancelled" || rawStatus === "canceled") status = "cancelled";

  const comments = String(
    merged.comments ??
      merged.comment ??
      merged.guest_comment ??
      merged.guest_comments ??
      merged.notes ??
      merged.note ??
      merged.special_requests ??
      merged.special_request ??
      merged.requests ??
      merged.request ??
      (nestedGuest ? nestedGuest.comments ?? nestedGuest.comment ?? nestedGuest.notes : undefined) ??
      ""
  );
  const stepFree =
    booleanOrUndefined(merged.step_free) ??
    booleanOrUndefined(merged.stepFree) ??
    booleanOrUndefined(merged.requires_step_free) ??
    booleanOrUndefined(merged.accessible) ??
    booleanOrUndefined(merged.accessibility) ??
    (nestedGuest
      ? (booleanOrUndefined(nestedGuest.step_free) ?? booleanOrUndefined(nestedGuest.stepFree))
      : undefined) ??
    /\b(step[- ]?free|wheelchair|mobility|cannot use stairs|can't use stairs|no stairs|ground floor|floor 1|first floor)\b/i.test(
      comments
    );

  const rawChildren = merged.children ?? merged.num_children ?? merged.kids;
  const children =
    typeof rawChildren === "number" && Number.isFinite(rawChildren)
      ? rawChildren
      : typeof rawChildren === "string" && /^\d+$/.test(rawChildren.trim())
        ? Number.parseInt(rawChildren.trim(), 10)
        : undefined;

  const arrivedAtStr = stringOrUndefined(merged.arrived_at);
  const arrivedAtMinutes =
    typeof merged.arrived_at_minutes === "number"
      ? merged.arrived_at_minutes
      : parseHotelTimeToMinutes(arrivedAtStr);

  const assignedRoom =
    stringOrNumberAsString(merged.assigned_room) ??
    stringOrNumberAsString(merged.room_number) ??
    stringOrNumberAsString(merged.room) ??
    null;

  return {
    id,
    guestName,
    roomType,
    status,
    assignedRoom,
    stepFree,
    comments,
    ...(children !== undefined ? { children } : {}),
    hasExplicitRoomType,
    checkinTime: stringOrUndefined(merged.checkin_time ?? merged.arrival_time),
    checkoutTime: stringOrUndefined(merged.checkout_time ?? merged.departure_time),
    arrivedAtMinutes,
    lastEventSeq: typeof merged.seq === "number" ? merged.seq : 0,
    updatedAtMs: Date.now()
  };
}

