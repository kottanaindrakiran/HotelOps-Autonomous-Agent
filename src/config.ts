import dotenv from "dotenv";
import { z } from "zod";
import { ExecutionMode, ExecutionModeSchema } from "./types.js";

dotenv.config();

const EnvSchema = z.object({
  HOTEL_API_KEY: z.string().min(1, "HOTEL_API_KEY is required in .env"),
  HOTEL_API_BASE_URL: z
    .string()
    .url("HOTEL_API_BASE_URL must be a valid URL")
    .default("https://ai-interview.azzurrohotels.com/api/hotel/v1"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  STATE_FILE_PATH: z.string().default("./data/hotel-state.json"),
  POLL_INTERVAL_MS: z.coerce.number().int().positive().default(1000),
  REFRESH_INTERVAL_MS: z.coerce.number().int().positive().default(10000),
  REQUESTS_PER_SECOND: z.coerce.number().int().min(1).max(5).default(5)
});

export interface AppConfig {
  mode: ExecutionMode;
  apiKey: string;
  apiBaseUrl: string;
  logLevel: "debug" | "info" | "warn" | "error";
  stateFilePath: string;
  pollIntervalMs: number;
  refreshIntervalMs: number;
  requestsPerSecond: number;
  confirmFinal: boolean;
}

export function parseExecutionMode(argv: string[]): {
  mode: ExecutionMode;
  confirmFinal: boolean;
} {
  let mode: ExecutionMode = "dev";
  let confirmFinal = false;

  for (const arg of argv) {
    if (arg.startsWith("--mode=")) {
      const value = arg.slice("--mode=".length);
      mode = ExecutionModeSchema.parse(value);
    } else if (arg === "--confirm-final") {
      confirmFinal = true;
    }
  }

  return { mode, confirmFinal };
}

export function loadConfig(argv: string[] = process.argv.slice(2)): AppConfig {
  const { mode, confirmFinal } = parseExecutionMode(argv);
  const parsed = EnvSchema.safeParse(process.env);

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid configuration: ${issues}`);
  }

  return {
    mode,
    apiKey: parsed.data.HOTEL_API_KEY,
    apiBaseUrl: parsed.data.HOTEL_API_BASE_URL.replace(/\/+$/, ""),
    logLevel: parsed.data.LOG_LEVEL,
    stateFilePath: parsed.data.STATE_FILE_PATH,
    pollIntervalMs: parsed.data.POLL_INTERVAL_MS,
    refreshIntervalMs: parsed.data.REFRESH_INTERVAL_MS,
    requestsPerSecond: parsed.data.REQUESTS_PER_SECOND,
    confirmFinal: confirmFinal || process.env.CONFIRM_FINAL === "YES"
  };
}

