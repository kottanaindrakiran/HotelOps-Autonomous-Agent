import fs from "node:fs";
import path from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40
};

export interface LogEntry {
  timestamp: string;
  level: LogLevel;
  component: string;
  message: string;
  hotelTime?: string | undefined;
  context?: Record<string, unknown> | undefined;
}

export class Logger {
  private readonly minLevel: number;
  private readonly logFilePath: string | null;
  private currentHotelTime: string | undefined;

  constructor(
    level: LogLevel = "info",
    logFilePath: string | null = "./logs/hotelops.log"
  ) {
    this.minLevel = LEVEL_PRIORITY[level];
    this.logFilePath = logFilePath;
    if (this.logFilePath) {
      const dir = path.dirname(this.logFilePath);
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  setHotelTime(hotelTime: string): void {
    this.currentHotelTime = hotelTime;
  }

  debug(component: string, message: string, context?: Record<string, unknown>): void {
    this.log("debug", component, message, context);
  }

  info(component: string, message: string, context?: Record<string, unknown>): void {
    this.log("info", component, message, context);
  }

  warn(component: string, message: string, context?: Record<string, unknown>): void {
    this.log("warn", component, message, context);
  }

  error(component: string, message: string, context?: Record<string, unknown>): void {
    this.log("error", component, message, context);
  }

  private log(
    level: LogLevel,
    component: string,
    message: string,
    context?: Record<string, unknown>
  ): void {
    if (LEVEL_PRIORITY[level] < this.minLevel) {
      return;
    }

    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      component,
      message,
      ...(this.currentHotelTime ? { hotelTime: this.currentHotelTime } : {}),
      ...(context ? { context } : {})
    };

    const line = JSON.stringify(entry);

    if (level === "error") {
      console.error(line);
    } else if (level === "warn") {
      console.warn(line);
    } else {
      console.log(line);
    }

    if (this.logFilePath) {
      try {
        fs.appendFileSync(this.logFilePath, line + "\n", "utf8");
      } catch {
        // Avoid crashing operations if disk logging fails
      }
    }
  }
}

