# StayPilot — Intelligent Hotel Operations Controller

StayPilot is an autonomous, API-driven hotel operations controller and hospitality control centre built for the **CBIT PTE LTD – Azzurro Hotels** developer assessment. It continuously operates the virtual 20-room hotel from `06:00` to `22:00` (`hotel_time`) through the real Azzurro Hotels REST API—pairing strict deterministic rule guarantees with hybrid Gemini intelligence (`gemini-helium` server-side) for nuanced comments, empathetic guest replies, and unexpected incident planning.

---

## 1. Business Problem & Assessment Coverage

Azzurro Hotels runs a 4-floor, 20-room property (`x01–x02` single, `x03–x04` double, `x05` family; Floor 1 is `step_free`) across a compressed operating day (12-minute practice runs, 30-minute final run). StayPilot monitors every event and optimizes across all five operational pillars:

| Pillar | Weight | StayPilot Strategy |
| :--- | :---: | :--- |
| Predictive Room Allocation | 30 | Exact collective min-cost/max-weight matching across waiting guests and eligible rooms simultaneously, preserving scarce Floor 1 `step_free` and family (`x05`) rooms. |
| Dynamic Incident Response | 25 | Generic plain-English `notice` parser + validated Gemini action planner that enforces room/floor blocks, queues safe repairs/cleans, verifies state, and flags manual operator intervention. |
| Guest Communication & Maintenance | 20 | Multi-topic classification strictly using the 8 allowed topics, strict escalation (`refund` or `safety` only), zero-promise guardrails, reply-once enforcement, 30m safety SLA, 2h normal SLA, and 1-tech maintenance scheduler (45m, 2h SLA). |
| Guest Preference Intelligence | 15 | Rule-first + Gemini hybrid booking comment parser distinguishing mandatory constraints from flexible preferences while never inventing room attributes. |
| Deadline-Based Housekeeping | 10 | 2-cleaner scheduler (30m each, 4h checkout SLA) prioritizing rooms that unblock waiting guests, imminent deadlines, and upcoming room-type demand—never entering occupied rooms. |

---

## 2. Documented API Integration

Base URL: `https://ai-interview.azzurrohotels.com/api/hotel/v1`  
Authentication: `Authorization: Bearer <HOTEL_API_KEY>` (server-side only; never exposed to the browser or committed to Git)

StayPilot integrates **strictly** the eight documented endpoints:
- `GET /status`
- `GET /rooms`
- `GET /bookings`
- `GET /events?after=0`
- `POST /assign` (`booking_id`, `room`)
- `POST /clean` (`room`)
- `POST /repair` (`room`)
- `POST /reply` (`message_id`, `text`, `topics`, `escalate`)

A single **global FIFO rate limiter** (`HOTEL_RATE_LIMIT_RPS`, default `3.8` req/s, clamped safely below `5` req/s) governs both automated actions and manual dashboard overrides. All `GET` requests support timeouts and exponential backoff retries for `429`/`5xx`/network faults. Timed-out `POST` requests trigger **live hotel state reconciliation before retrying** to prevent duplicate dispatches.

---

## 3. System Architecture

- **Hotel API Client** (`src/server/hotelApiClient.ts`): Centralized HTTP client, shared sub-5 RPS limiter, timeouts, retries, and health counters.
- **Event Sync Engine** (`src/server/eventSyncEngine.ts`): Cursor-based paginated `GET /events` polling with ID/fingerprint deduplication.
- **State Manager** (`src/server/stateManager.ts`): Event-sourced synchronized ledger preventing stale hourly `/bookings` reports from overwriting newer events (`booking.changed`, `booking.cancelled`, `guest.arrived`, `guest.checked_out`, etc.).
- **Preference Parser** (`src/server/preferenceParser.ts`): Hybrid deterministic + Gemini (`gemini-helium`) booking comment interpreter validated strictly against the 20 real rooms.
- **Room Optimizer** (`src/server/roomOptimizer.ts`): Exact branch-and-bound collective weighted bipartite matching solver preserving scarce inventory.
- **Resource Scheduler** (`src/server/resourceScheduler.ts`): Deadline-aware housekeeping (`2` cleaners, `30m`, `4h` SLA) and maintenance (`1` technician, `45m`, `2h` SLA) schedulers.
- **Communication Processor** (`src/server/communicationProcessor.ts`): Strict 8-topic classifier (`room_problem`, `noise`, `late_arrival`, `early_checkin`, `refund`, `lost_property`, `safety`, `question`), mandatory safety/refund escalation, zero-promise filter, and Gemini reply drafting with instant deterministic fallback.
- **Incident Controller** (`src/server/incidentController.ts`): Adaptive notice analyzer and action planner using documented API capabilities only—no hardcoded scenario logic.
- **Decision Validator** (`src/server/decisionValidator.ts`): Pre-flight gate blocking invalid, duplicate, unsafe, or policy-violating automated and manual actions.
- **Execution Logger** (`src/server/executionLogger.ts`): Non-blocking in-memory + local JSONL audit logs (`logs/`, gitignored).
- **Controller Engine** (`src/server/controllerEngine.ts`): Singleton autonomous background loop running independently of the browser dashboard, streaming state over Server-Sent Events (`/api/stream`).

---

## 4. Beginner-Friendly Windows Setup Instructions

StayPilot can be exported and executed locally on **Windows 10/11** without any cloud hosting.

### Step 1: Install Node.js
1. Download the latest **Node.js 22 LTS** installer from [https://nodejs.org](https://nodejs.org).
2. Run the installer with default settings.
3. Open **Command Prompt** or **PowerShell** and verify:
   ```powershell
   node -v
   npm -v
   ```

### Step 2: Open the Project & Install Dependencies
```powershell
cd C:\path\to\staypilot
npm install
```

### Step 3: Configure Your `.env` File
1. Copy `.env.example` to a new file named `.env`:
   ```powershell
   copy .env.example .env
   ```
2. Open `.env` in Notepad and enter your server-side keys:
   ```env
   HOTEL_API_KEY=your_real_azzurro_api_key_here
   HOTEL_API_BASE_URL=https://ai-interview.azzurrohotels.com/api/hotel/v1
   GEMINI_API_KEY=your_optional_gemini_api_key_here
   PORT=3000
   HOTEL_RATE_LIMIT_RPS=3.8
   ```
   *(Leave `GEMINI_API_KEY` blank if you want pure deterministic rules mode. Never share or commit `.env`.)*

### Step 4: Option A — Run the Live Web Control Centre
```powershell
npm run dev
```
Open your browser to `http://localhost:3000`.
- StayPilot **will not** auto-start your assessment run.
- Click **Sync Now** to verify connectivity and inspect `hotel_time`.
- Start your practice or final run on the official Azzurro Hotels website, then click **Start Automation** in StayPilot.

For a production build locally:
```powershell
npm run build
npm start
```

### Step 5: Option B — Run the Standalone Headless CLI (No Browser)
```powershell
# Connectivity check only (read-only)
npm run cli -- --check-only

# Full autonomous hybrid mode (writes JSONL logs to logs/)
npm run cli

# Deterministic rules-only mode (zero LLM latency)
npm run cli -- --rules-only
```
Press `Ctrl+C` at any time to stop cleanly; StayPilot automatically stops when the API confirms the hotel day has ended.

---

## 5. Running Automated Tests

Tests use Node's built-in test runner with **isolated mock fixtures strictly inside `tests/staypilot.test.ts`**:
```powershell
npm test
```

Coverage includes:
- Simultaneous arrivals & collective matching preserving Floor 1 `step_free` rooms
- `step_free` Floor 1 hard constraint enforcement
- Allowed room upgrades vs forbidden downgrades
- Booking changes & cancellations releasing rooms
- Stale hourly booking report protection via event-sourced precedence
- Housekeeping 4-hour deadlines, occupied-room protection, and 2-cleaner cap
- Urgent safety messages (`30m` SLA, `escalate: true`) & maintenance ticket creation
- Refund escalation (`escalate: true`), non-escalation of routine inquiries, zero-promise enforcement, reply-once enforcement, and allowed 8-topic validation
- Single repair technician capacity & safety-first prioritization
- Cursor pagination & event deduplication
- `429`/`500` GET retries & POST timeout reconcile-before-retry
- Unexpected mid-day plain-English notices
- Clean auto-stop on day completion

---

## 6. Assumptions & Limitations

- Because the live assessment API may evolve response envelopes between runs, the normalizer in `stateManager.ts` and `eventSyncEngine.ts` defensively reads canonical field names (`booking_id`, `room`, `hotel_time`, `events`, `next_cursor`, etc.) while keeping the raw payload attached—never inventing undocumented endpoints or fictional room amenities.
- Local room/floor restrictions triggered by incident notices prevent StayPilot from assigning rooms inside restricted zones, while leaving physical guest relocations flagged for explicit operator review to avoid unnecessary disruption.
- Runtime logs (`logs/*.jsonl`) and `.env` are excluded from Git via `.gitignore` to protect credentials and run data.

## Waiting for a hotel day

StayPilot polls the status endpoint while the dashboard is in standby. When a new
day begins, it clears the previous session and immediately reads rooms, bookings
and events. Select **Auto-start next day** in the dashboard to arm one run, then
start the day yourself on the official assessment page. The setting is consumed
when automation starts and must be armed again for the next day.

## Verification and deployment

Run `npm ci`, `npm run lint`, `npm test`, `npm run build`, `npm run test:integration`
and `npm run eval -- --ci`. Integration tests launch the built Express app with a
loopback mock hotel. The Eval uses synthetic hotel data and a simulated Gemini
adapter. CI runs these checks on repair branches and main with no live credentials.

The local dashboard binds to `127.0.0.1` and defaults to
`http://127.0.0.1:3000`. A credentialed web process and headless writer share an
exclusive OS lock on the machine. The headless `--check-only` command remains
read-only and may run while the dashboard owns the lock.

`render.yaml` configures an authenticated HTTPS dashboard backed by Express.
It deploys main after CI passes and requires an authorized Render account and
approval of the listed paid plan before provisioning. Use the server-side
`STAYPILOT_OPERATOR_PASSWORD` with username `operator`. Keep the hotel API key in
the local environment until a cross-host writer lock is available. Public mode
requires the built application and currently refuses live hotel credentials.
The Render blueprint leaves live keys unset.


For a public dashboard with a custom domain, set server-side `APP_URL` to its
exact HTTPS origin, with no path. Render's service URL is the fallback when
`APP_URL` is unset. Preserve the external Host at the edge. If a reverse proxy
rewrites Host, set `STAYPILOT_TRUST_PROXY` to its IP address or CIDR range and
have that proxy overwrite both `X-Forwarded-Host` and `X-Forwarded-Proto`.
Requests from other peers use the direct Host. Dashboard actions stay on the
origin from which the page was loaded.
