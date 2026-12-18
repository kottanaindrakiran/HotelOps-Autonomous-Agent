# HotelOps Autonomous Hotel Agent

A standalone Node.js + TypeScript autonomous hotel operations engine built for the CBIT PTE LTD developer interview challenge. It operates a simulated 20-room hotel for a full hotel day (`06:00–22:00`) via the provided REST API.

## Architecture

Each operational concern is isolated into a dedicated module under `src/`:

- `src/api-client.ts` — Authenticated REST client (`Authorization: Bearer ${HOTEL_API_KEY}`) using native `fetch`, sliding-window rate limiting (max 5 requests/second), exponential backoff retries for transient errors (`429`, `5xx`, network failures), and Zod response normalization.
- `src/hotel-state.ts` — Persistent local state (`data/hotel-state.json`) with atomic writes, event deduplication, monotonic event-sequence reconciliation (prioritizing newer events over stale `GET /bookings` snapshots), and unified deadline tracking.
- `src/booking-manager.ts` — Room suitability and scoring engine enforcing room type hierarchy (`single` < `double` < `family`), floor 1 restrictions for step-free guests, comment/preference parsing, cancellation cleanup, and 30-minute arrival waiting retries.
- `src/scheduler.ts` — Staff availability tracker preventing overlapping jobs for the 2 cleaners and 1 repair technician.
- `src/housekeeping-manager.ts` — Schedules 30-minute cleaning jobs after checkout within a 4-hour deadline, never cleaning occupied rooms.
- `src/maintenance-manager.ts` — Schedules 45-minute repair jobs within a 2-hour deadline, prioritizing safety-related repairs.
- `src/guest-message-manager.ts` — Classifies guest messages across all 8 topics (`room_problem`, `noise`, `late_arrival`, `early_checkin`, `refund`, `lost_property`, `safety`, `question`), enforces 30-minute safety / 2-hour standard deadlines, escalates safety and refund requests (`escalate=true`), never promises refunds, and prevents duplicate replies.
- `src/notice-manager.ts` — Dynamic notice parser, planner, executor, and post-condition verifier that extracts deadlines, affected rooms/floors/bookings, and required actions using only supported API operations (`/assign`, `/clean`, `/repair`, `/reply`) without hardcoding specific notices.

## Supported API Contract

- `GET /status`
- `GET /rooms`
- `GET /bookings`
- `GET /events?after={event_id}`
- `POST /assign` with `{ booking_id, room }`
- `POST /clean` with `{ room }`
- `POST /repair` with `{ room }`
- `POST /reply` with `{ message_id, text, topics, escalate }`
- `src/orchestrator.ts` — Main event-processing loop polling `GET /events?after={event_id}` and refreshing `GET /rooms`, `GET /bookings`, and `GET /status`, while rendering live operational status.
- `src/logger.ts` — Structured JSON operational logging to stdout/stderr and `logs/hotelops.log`.
- `src/index.ts` — CLI entry point supporting `dev`, `practice`, and `final` modes with explicit confirmation guard for `final`.

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Create `.env` from `.env.example` and set your API key:
   ```bash
   cp .env.example .env
   ```
3. Build TypeScript:
   ```bash
   npm run build
   ```

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `HOTEL_API_KEY` | *(required)* | Bearer token for the HotelOps REST API |
| `HOTEL_API_BASE_URL` | `https://ai-interview.azzurrohotels.com/api/hotel/v1` | Base URL for all API calls |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error` |
| `STATE_FILE_PATH` | `./data/hotel-state.json` | Local persistence path for crash recovery |
| `POLL_INTERVAL_MS` | `1000` | Event/status polling interval |
| `REFRESH_INTERVAL_MS` | `10000` | Periodic `/rooms` and `/bookings` refresh interval |
| `REQUESTS_PER_SECOND` | `5` | Hard rate limit cap (1–5 req/s) |

## Execution Modes

All modes run the exact same operational engine:

- **Development (watch mode):**
  ```bash
  npm run dev
  ```
- **Practice mode:**
  ```bash
  npm run practice
  ```
- **Final mode (requires explicit confirmation):**
  ```bash
  npm run final
  ```
  Final mode will not start automatically. It requires typing `START FINAL` at the interactive prompt (or passing `--confirm-final` / `CONFIRM_FINAL=YES`).

## Testing & Verification

All unit tests use mocked `fetch` responses and never perform real API calls:

```bash
npm test         # Run Vitest unit test suite
npm run typecheck # Run TypeScript strict type checking
npm run lint      # Run ESLint across src and tests
npm run build     # Compile to dist/
```

