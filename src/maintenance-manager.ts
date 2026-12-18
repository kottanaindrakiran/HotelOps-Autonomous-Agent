import { ApiError, HotelApiClient } from "./api-client.js";
import { HotelState } from "./hotel-state.js";
import { Logger } from "./logger.js";
import { StaffScheduler } from "./scheduler.js";
import { RepairTask } from "./types.js";

export const REPAIR_DURATION_MINUTES = 45;
export const REPAIR_DEADLINE_MINUTES = 120; // 2 hotel hours

export function isSafetyRelatedIssue(description: string): boolean {
  return /\b(gas|smoke|fire|spark|electrical|shock|flood|leak|broken lock|lock broken|security|hazard|unsafe|carbon monoxide|alarm|emergency|glass)\b/i.test(
    description
  );
}

export class MaintenanceManager {
  constructor(
    private readonly state: HotelState,
    private readonly scheduler: StaffScheduler,
    private readonly apiClient: HotelApiClient,
    private readonly logger: Logger
  ) {}

  scheduleRepair(
    roomNumber: string,
    description: string,
    currentMinutes: number,
    forceSafety?: boolean
  ): RepairTask | null {
    if (!roomNumber || !/^[1-4]0[1-5]$/.test(roomNumber)) {
      return null;
    }
    const room = this.state.getRoom(roomNumber);
    if (!room) return null;

    const existingActive = this.state
      .getRepairTasks()
      .find(
        (t) =>
          t.roomNumber === roomNumber &&
          (t.status === "scheduled" || t.status === "in_progress")
      );
    if (existingActive) {
      return existingActive;
    }

    const safetyRelated = forceSafety ?? isSafetyRelatedIssue(description);
    const taskId = `repair-${roomNumber}-${currentMinutes}`;

    const slot = this.scheduler.reserveSlot(
      "technician",
      taskId,
      currentMinutes,
      REPAIR_DURATION_MINUTES
    );
    if (!slot) {
      this.logger.error("maintenance", "No technician available in roster", { roomNumber });
      return null;
    }

    const task: RepairTask = {
      id: taskId,
      roomNumber,
      description,
      safetyRelated,
      technicianId: slot.staffId,
      startMinutes: slot.startMinutes,
      endMinutes: slot.endMinutes,
      deadlineMinutes: currentMinutes + REPAIR_DEADLINE_MINUTES,
      status: "scheduled",
      dispatchedToApi: false
    };

    this.state.upsertRepairTask(task);
    this.state.upsertRoom({
      ...room,
      needsRepair: true
    });

    if (safetyRelated) {
      this.state.recordEscalation(
        "repair",
        task.id,
        `Safety-related repair in room ${roomNumber}: ${description}`,
        currentMinutes
      );
    }

    this.logger.info("maintenance", "Scheduled repair task", {
      taskId: task.id,
      roomNumber,
      safetyRelated,
      technicianId: task.technicianId,
      startMinutes: task.startMinutes,
      endMinutes: task.endMinutes,
      deadlineMinutes: task.deadlineMinutes
    });

    return task;
  }

  async dispatchDueRepairs(currentMinutes: number): Promise<void> {
    // Prioritize safety-related repairs first, then earliest deadline
    const pending = this.state
      .getRepairTasks()
      .filter((t) => t.status === "scheduled" && !t.dispatchedToApi && t.startMinutes <= currentMinutes)
      .sort((a, b) => {
        if (a.safetyRelated !== b.safetyRelated) {
          return a.safetyRelated ? -1 : 1;
        }
        return a.deadlineMinutes - b.deadlineMinutes;
      });

    for (const task of pending) {
      const hasInProgressRepair = this.state
        .getRepairTasks()
        .some(
          (t) =>
            t.technicianId === task.technicianId &&
            t.status === "in_progress" &&
            t.id !== task.id
        );
      if (hasInProgressRepair) {
        continue;
      }

      try {
        await this.apiClient.dispatchRepair(task.roomNumber);

        this.state.upsertRepairTask({
          ...task,
          status: "in_progress",
          dispatchedToApi: true
        });

        const room = this.state.getRoom(task.roomNumber);
        if (room) {
          this.state.upsertRoom({
            ...room,
            needsRepair: true,
            repairInProgress: true
          });
        }

        const staff = this.state.getStaffMember(task.technicianId);
        if (staff) {
          this.state.upsertStaffMember({
            ...staff,
            currentTaskId: task.id
          });
        }

        this.logger.info("maintenance", "Dispatched repair task to API", {
          taskId: task.id,
          roomNumber: task.roomNumber,
          safetyRelated: task.safetyRelated
        });
      } catch (err) {
        if (err instanceof ApiError && err.statusCode === 404) {
          this.state.upsertRepairTask({ ...task, status: "failed" });
          this.scheduler.releaseStaff(task.technicianId, task.id, currentMinutes);
          this.logger.error("maintenance", "Repair room not found (404), marking task failed", {
            taskId: task.id,
            roomNumber: task.roomNumber
          });
          continue;
        }
        if (err instanceof ApiError && err.statusCode === 409) {
          this.logger.warn("maintenance", "Technician busy on server (409), deferring dispatch", {
            taskId: task.id,
            roomNumber: task.roomNumber
          });
          break;
        }
        throw err;
      }
    }
  }

  handleRepairFinished(roomNumber: string, currentMinutes: number): void {
    const room = this.state.getRoom(roomNumber);
    if (room) {
      this.state.upsertRoom({
        ...room,
        needsRepair: false,
        repairInProgress: false,
        outOfOrder: false
      });
    }

    const activeTask = this.state
      .getRepairTasks()
      .find(
        (t) =>
          t.roomNumber === roomNumber &&
          (t.status === "in_progress" || t.status === "scheduled")
      );

    if (activeTask) {
      this.state.upsertRepairTask({
        ...activeTask,
        status: "completed"
      });
      this.scheduler.releaseStaff(activeTask.technicianId, activeTask.id, currentMinutes);
      this.logger.info("maintenance", "Repair completed", {
        taskId: activeTask.id,
        roomNumber
      });
    }
  }
}
