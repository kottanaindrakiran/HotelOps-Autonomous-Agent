import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { HotelApiClient } from "./api-client.js";
import { loadConfig } from "./config.js";
import { HotelState } from "./hotel-state.js";
import { Logger } from "./logger.js";
import { HotelOrchestrator } from "./orchestrator.js";

async function confirmFinalExecution(): Promise<boolean> {
  if (!input.isTTY) {
    return false;
  }

  const rl = readline.createInterface({ input, output });
  try {
    const answer = await rl.question(
      "⚠️  FINAL MODE WARNING: You are about to run the autonomous agent against the FINAL evaluation hotel day.\nType 'START FINAL' to confirm: "
    );
    return answer.trim() === "START FINAL";
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = new Logger(config.logLevel);

  if (config.mode === "final" && !config.confirmFinal) {
    const confirmed = await confirmFinalExecution();
    if (!confirmed) {
      logger.warn("cli", "Final mode aborted: explicit confirmation not provided");
      console.error(
        "Final mode requires explicit confirmation (interactive 'START FINAL', --confirm-final, or CONFIRM_FINAL=YES)."
      );
      process.exitCode = 1;
      return;
    }
  }

  const apiClient = new HotelApiClient({
    baseUrl: config.apiBaseUrl,
    apiKey: config.apiKey,
    requestsPerSecond: config.requestsPerSecond,
    logger
  });

  const state = new HotelState(config.stateFilePath);
  const orchestrator = new HotelOrchestrator(state, apiClient, logger, {
    mode: config.mode,
    pollIntervalMs: config.pollIntervalMs,
    refreshIntervalMs: config.refreshIntervalMs
  });

  const shutdown = () => {
    logger.info("cli", "Received shutdown signal, saving state...");
    orchestrator.stop();
    state.save();
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await orchestrator.run();
}

main().catch((err) => {
  console.error("Fatal error:", err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});

