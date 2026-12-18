import { z } from "zod";

export const ExecutionModeSchema = z.enum(["dev", "practice", "final"]);
export type ExecutionMode = z.infer<typeof ExecutionModeSchema>;

export const RoomTypeSchema = z.enum(["single", "double", "family"]);
export type RoomType = z.infer<typeof RoomTypeSchema>;

export const ROOM_TYPE_RANK: Record<RoomType, number> = {
  single: 1,
  double: 2,
  family: 3
};

export const MessageTopicSchema = z.enum([
  "room_problem",
  "noise",
  "late_arrival",
  "early_checkin",
  "refund",
  "lost_property",
  "safety",
  "question"
]);
export type MessageTopic = z.infer<typeof MessageTopicSchema>;

export const EventTypeSchema = z.enum([
  "booking.created",
  "booking.changed",
  "booking.cancelled",
  "guest.arrived",
  "guest.checked_out",
  "message.received",
  "cleaning.finished",
  "repair.finished",
  "notice"
]);
export type HotelEventType = z.infer<typeof EventTypeSchema>;

export interface Room {
  number: string;
  floor: number;
  type: RoomType;
  occupied: boolean;
  clean: boolean;
  cleaningInProgress: boolean;
  needsRepair: boolean;
  repairInProgress: boolean;
  outOfOrder: boolean;
  blockedByNoticeId?: string | undefined;
  assignedBookingId: string | null;
  features: string[];
  notes?: string | undefined;
}

export type BookingStatus =
  | "pending"
  | "confirmed"
  | "arrived"
  | "checked_in"
  | "checked_out"
  | "cancelled";

export interface Booking {
  id: string;
  guestName: string;
  roomType: RoomType;
  status: BookingStatus;
  assignedRoom: string | null;
  stepFree: boolean;
  comments: string;
  children?: number | undefined;
  hasExplicitRoomType?: boolean | undefined;
  checkinTime?: string | undefined;
  checkoutTime?: string | undefined;
  arrivedAtMinutes: number | null;
  lastEventSeq: number;
  updatedAtMs: number;
}

export interface GuestMessage {
  id: string;
  bookingId?: string | undefined;
  guestName?: string | undefined;
  roomNumber?: string | undefined;
  content: string;
  receivedAtMinutes: number;
  deadlineMinutes: number;
  topics: MessageTopic[];
  escalate: boolean;
  replied: boolean;
  replyStatus?: "pending" | "replied" | "already_replied" | "not_found" | "failed" | undefined;
  replyAttempts?: number | undefined;
  replyText?: string | undefined;
  repliedAtMinutes?: number | undefined;
}

export interface CleaningTask {
  id: string;
  roomNumber: string;
  cleanerId: string;
  startMinutes: number;
  endMinutes: number;
  deadlineMinutes: number;
  status: "scheduled" | "in_progress" | "completed" | "failed";
  dispatchedToApi: boolean;
}

export interface RepairTask {
  id: string;
  roomNumber: string;
  description: string;
  safetyRelated: boolean;
  technicianId: string;
  startMinutes: number;
  endMinutes: number;
  deadlineMinutes: number;
  status: "scheduled" | "in_progress" | "completed" | "failed";
  dispatchedToApi: boolean;
}

export interface OperationalNotice {
  id: string;
  title: string;
  content: string;
  receivedAtMinutes: number;
  deadlineMinutes: number | null;
  holdUntilMinutes?: number | null | undefined;
  affectedRooms: string[];
  affectedBookings: string[];
  requiredActions: NoticeAction[];
  status: "pending" | "in_progress" | "completed" | "failed";
  verificationNotes?: string | undefined;
}

export interface NoticeAction {
  type:
    | "assign_room"
    | "evacuate_room"
    | "block_room"
    | "unblock_room"
    | "schedule_cleaning"
    | "schedule_repair";
  description: string;
  targetId?: string | undefined;
  payload?: Record<string, unknown> | undefined;
  completed: boolean;
}

export interface HotelEvent {
  id: string;
  seq: number;
  type: HotelEventType | string;
  hotelTime?: string | undefined;
  timestamp?: string | undefined;
  payload: Record<string, unknown>;
}

export interface HotelStatus {
  hotelTime: string;
  hotelMinutes: number;
  dayStarted: boolean;
  dayEnded: boolean;
  raw?: Record<string, unknown> | undefined;
}

export interface StaffMember {
  id: string;
  role: "cleaner" | "technician";
  busyUntilMinutes: number;
  currentTaskId: string | null;
}

export interface DeadlineItem {
  id: string;
  kind: "allocation_wait" | "cleaning" | "repair" | "message_reply" | "notice";
  targetId: string;
  description: string;
  dueMinutes: number;
  priority: "critical" | "high" | "normal";
}

export interface PersistedHotelState {
  version: number;
  lastEventId: string | null;
  lastEventSeq: number;
  processedEventIds: string[];
  hotelTime: string;
  hotelMinutes: number;
  dayStarted: boolean;
  dayEnded: boolean;
  rooms: Record<string, Room>;
  bookings: Record<string, Booking>;
  messages: Record<string, GuestMessage>;
  cleaningTasks: Record<string, CleaningTask>;
  repairTasks: Record<string, RepairTask>;
  notices: Record<string, OperationalNotice>;
  staff: Record<string, StaffMember>;
  escalations: Array<{
    id: string;
    sourceType: "message" | "repair" | "notice";
    sourceId: string;
    reason: string;
    hotelMinutes: number;
  }>;
}

export function parseHotelTimeToMinutes(timeStr: string | undefined | null): number | null {
  if (!timeStr) return null;
  const trimmed = timeStr.trim();

  // Match HH:MM or HH:MM:SS with optional am/pm (e.g. "4:55pm", "16:35")
  const hhmmMatch = /^(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?$/i.exec(trimmed);
  if (hhmmMatch) {
    let hours = Number(hhmmMatch[1]);
    const mins = Number(hhmmMatch[2]);
    const meridiem = hhmmMatch[3]?.toLowerCase();
    if (meridiem === "pm" && hours < 12) hours += 12;
    if (meridiem === "am" && hours === 12) hours = 0;
    if (hours >= 0 && hours <= 24 && mins >= 0 && mins < 60) {
      return hours * 60 + mins;
    }
  }

  // Match ISO timestamp
  const isoMatch = /T(\d{2}):(\d{2})/.exec(trimmed);
  if (isoMatch) {
    const hours = Number(isoMatch[1]);
    const mins = Number(isoMatch[2]);
    return hours * 60 + mins;
  }

  return null;
}

export function formatMinutesToHotelTime(minutes: number): string {
  const clamped = Math.max(0, Math.floor(minutes));
  const h = Math.floor(clamped / 60) % 24;
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function deriveRoomTypeFromNumber(roomNumber: string): RoomType {
  const lastDigit = roomNumber.trim().slice(-1);
  if (lastDigit === "1" || lastDigit === "2") return "single";
  if (lastDigit === "3" || lastDigit === "4") return "double";
  if (lastDigit === "5") return "family";
  return "single";
}

export function deriveFloorFromNumber(roomNumber: string): number {
  const parsed = Number.parseInt(roomNumber.trim(), 10);
  if (Number.isNaN(parsed) || parsed < 100) return 1;
  return Math.floor(parsed / 100);
}
