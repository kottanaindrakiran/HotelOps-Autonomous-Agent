import { HotelState } from "./hotel-state.js";
import { StaffMember } from "./types.js";

export interface ScheduledSlot {
  staffId: string;
  startMinutes: number;
  endMinutes: number;
}

export class StaffScheduler {
  constructor(private readonly state: HotelState) {}

  getStaffByRole(role: "cleaner" | "technician"): StaffMember[] {
    return this.state
      .getStaff()
      .filter((s) => s.role === role)
      .sort((a, b) => a.busyUntilMinutes - b.busyUntilMinutes);
  }

  /**
   * Reserves the earliest non-overlapping slot for a staff member of the given role.
   */
  reserveSlot(
    role: "cleaner" | "technician",
    taskId: string,
    currentMinutes: number,
    durationMinutes: number
  ): ScheduledSlot | null {
    const candidates = this.getStaffByRole(role);
    if (candidates.length === 0) return null;

    // Pick staff member who becomes free earliest
    const chosen = candidates[0]!;
    const startMinutes = Math.max(currentMinutes, chosen.busyUntilMinutes);
    const endMinutes = startMinutes + durationMinutes;

    this.state.upsertStaffMember({
      ...chosen,
      busyUntilMinutes: endMinutes
    });

    return {
      staffId: chosen.id,
      startMinutes,
      endMinutes
    };
  }

  isStaffAvailableNow(staffId: string, currentMinutes: number): boolean {
    const member = this.state.getStaffMember(staffId);
    if (!member) return false;
    return member.busyUntilMinutes <= currentMinutes && member.currentTaskId === null;
  }

  releaseStaff(staffId: string, taskId: string, currentMinutes: number): void {
    const member = this.state.getStaffMember(staffId);
    if (!member) return;

    const remainingActive = [
      ...this.state.getCleaningTasks(),
      ...this.state.getRepairTasks()
    ].filter(
      (t) =>
        ("cleanerId" in t ? t.cleanerId : t.technicianId) === staffId &&
        t.id !== taskId &&
        (t.status === "in_progress" || t.status === "scheduled")
    );

    const maxRemainingEnd = remainingActive.reduce(
      (max, t) => Math.max(max, t.endMinutes),
      currentMinutes
    );

    const activeInProgress = remainingActive.find((t) => t.status === "in_progress");

    this.state.upsertStaffMember({
      ...member,
      busyUntilMinutes: maxRemainingEnd,
      currentTaskId: activeInProgress ? activeInProgress.id : null
    });
  }
}
