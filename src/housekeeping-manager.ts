import { ApiError, HotelApiClient } from "./api-client.js";
import { HotelState } from "./hotel-state.js";
import { Logger } from "./logger.js";
import { StaffScheduler } from "./scheduler.js";
import { CleaningTask, ROOM_TYPE_RANK } from "./types.js";

export const CLEANING_DURATION_MINUTES = 30;
export const CLEANING_DEADLINE_MINUTES = 240; // 4 hotel hours

export class HousekeepingManager {
  constructor(
    private readonly state: HotelState,
    private readonly scheduler: StaffScheduler,
    private readonly apiClient: HotelApiClient,
    private readonly logger: Logger
  ) {}

  scheduleCleaningForRoom(roomNumber: string, currentMinutes: number): CleaningTask | null {
    if (!roomNumber || !/^[1-4]0[1-5]$/.test(roomNumber)) {
      return null;
    }
    const room = this.state.getRoom(roomNumber);
    if (!room) return null;

    // Never clean occupied rooms
    if (room.occupied) {
      this.logger.warn("housekeeping", "Skipped cleaning request for occupied room", {
        roomNumber
      });
      return null;
    }

    if (room.clean && !room.cleaningInProgress) {
      return null;
    }

    // Avoid duplicate active cleaning tasks for the same room
    const existingActive = this.state
      .getCleaningTasks()
      .find(
        (t) =>
          t.roomNumber === roomNumber &&
          (t.status === "scheduled" || t.status === "in_progress")
      );
    if (existingActive) {
      return existingActive;
    }

    const taskId = `clean-${roomNumber}-${currentMinutes}`;
    const slot = this.scheduler.reserveSlot(
      "cleaner",
      taskId,
      currentMinutes,
      CLEANING_DURATION_MINUTES
    );
    if (!slot) {
      this.logger.error("housekeeping", "No cleaners available in roster", { roomNumber });
      return null;
    }

    const task: CleaningTask = {
      id: taskId,
      roomNumber,
      cleanerId: slot.staffId,
      startMinutes: slot.startMinutes,
      endMinutes: slot.endMinutes,
      deadlineMinutes: currentMinutes + CLEANING_DEADLINE_MINUTES,
      status: "scheduled",
      dispatchedToApi: false
    };

    this.state.upsertCleaningTask(task);
    this.logger.info("housekeeping", "Scheduled room cleaning", {
      taskId: task.id,
      roomNumber,
      cleanerId: task.cleanerId,
      startMinutes: task.startMinutes,
      endMinutes: task.endMinutes,
      deadlineMinutes: task.deadlineMinutes
    });

    return task;
  }

  private getCleaningPriorityScore(roomNumber: string): number {
    const room = this.state.getRoom(roomNumber);
    if (!room) return 0;

    let score = 0;
    const waitingBookings = this.state
      .getBookings()
      .filter((b) => (b.status === "arrived" || b.status === "confirmed") && !b.assignedRoom);

    for (const b of waitingBookings) {
      if (ROOM_TYPE_RANK[room.type] >= ROOM_TYPE_RANK[b.roomType]) {
        score += b.status === "arrived" ? 100 : 20;
      }
      if (b.stepFree && room.floor === 1) {
        score += 150;
      }
    }
    return score;
  }

  private isRoomOccupiedByBooking(roomNumber: string): boolean {
    return this.state
      .getBookings()
      .some(
        (b) =>
          b.assignedRoom === roomNumber &&
          (b.status === "checked_in" || b.status === "arrived")
      );
  }

  private async refreshRoomsSafe(): Promise<void> {
    try {
      const rooms = await this.apiClient.getRooms();
      if (rooms.length > 0) {
        this.state.reconcileRoomsFromApi(rooms);
      }
    } catch {
      // Keep local state if GET /rooms fails transiently
    }
  }

  async dispatchDueCleaningTasks(currentMinutes: number): Promise<void> {
    const tasks = this.state
      .getCleaningTasks()
      .filter((t) => t.status === "scheduled" && !t.dispatchedToApi && t.startMinutes <= currentMinutes)
      .sort((a, b) => {
        const prioDiff =
          this.getCleaningPriorityScore(b.roomNumber) -
          this.getCleaningPriorityScore(a.roomNumber);
        if (prioDiff !== 0) return prioDiff;
        if (a.deadlineMinutes !== b.deadlineMinutes) {
          return a.deadlineMinutes - b.deadlineMinutes;
        }
        return a.startMinutes - b.startMinutes;
      });

    if (tasks.length > 0) {
      await this.refreshRoomsSafe();
    }

    for (const task of tasks) {
      const room = this.state.getRoom(task.roomNumber);
      if (!room || room.occupied || this.isRoomOccupiedByBooking(task.roomNumber)) {
        this.logger.warn("housekeeping", "Skipped cleaning dispatch because room is occupied", {
          taskId: task.id,
          roomNumber: task.roomNumber
        });
        continue;
      }

      const cleanerBusy = this.state
        .getCleaningTasks()
        .some((t) => t.cleanerId === task.cleanerId && t.status === "in_progress");
      if (cleanerBusy) {
        continue;
      }

      try {
        await this.apiClient.dispatchCleaning(task.roomNumber);

        this.state.upsertCleaningTask({
          ...task,
          status: "in_progress",
          dispatchedToApi: true
        });

        this.state.upsertRoom({
          ...room,
          cleaningInProgress: true
        });

        const staff = this.state.getStaffMember(task.cleanerId);
        if (staff) {
          this.state.upsertStaffMember({
            ...staff,
            currentTaskId: task.id
          });
        }

        this.logger.info("housekeeping", "Dispatched cleaning job to API", {
          taskId: task.id,
          roomNumber: task.roomNumber,
          cleanerId: task.cleanerId
        });
      } catch (err) {
        if (err instanceof ApiError && err.statusCode === 404) {
          this.state.upsertCleaningTask({ ...task, status: "failed" });
          this.scheduler.releaseStaff(task.cleanerId, task.id, currentMinutes);
          this.logger.error("housekeeping", "Cleaning room not found (404), marking task failed", {
            taskId: task.id,
            roomNumber: task.roomNumber
          });
          continue;
        }
        if (err instanceof ApiError && err.statusCode === 409) {
          this.logger.warn("housekeeping", "Cleaner busy on server (409), deferring dispatch", {
            taskId: task.id,
            roomNumber: task.roomNumber,
            cleanerId: task.cleanerId
          });
          break;
        }
        throw err;
      }
    }
  }

  async scanAndScheduleDirtyRooms(currentMinutes: number): Promise<void> {
    for (const room of this.state.getRooms()) {
      if (!room.occupied && !room.clean && !room.cleaningInProgress && !room.outOfOrder) {
        this.scheduleCleaningForRoom(room.number, currentMinutes);
      }
    }
    await this.dispatchDueCleaningTasks(currentMinutes);
  }

  handleCleaningFinished(roomNumber: string, currentMinutes: number): void {
    const room = this.state.getRoom(roomNumber);
    if (room) {
      this.state.upsertRoom({
        ...room,
        clean: true,
        cleaningInProgress: false
      });
    }

    const activeTask = this.state
      .getCleaningTasks()
      .find(
        (t) =>
          t.roomNumber === roomNumber &&
          (t.status === "in_progress" || t.status === "scheduled")
      );

    if (activeTask) {
      this.state.upsertCleaningTask({
        ...activeTask,
        status: "completed"
      });
      this.scheduler.releaseStaff(activeTask.cleanerId, activeTask.id, currentMinutes);
      this.logger.info("housekeeping", "Cleaning completed", {
        taskId: activeTask.id,
        roomNumber,
        cleanerId: activeTask.cleanerId
      });
    }
  }
}

