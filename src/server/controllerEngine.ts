import {
  HOTEL_CONSTANTS,
  type AlertItem,
  type BookingInfo,
  type EngineMode,
  type GuestMessage,
  type HotelSnapshot,
  type IncidentNotice,
  type MessageTopic,
  type PriorityTask,
  type RoomAllocationDecision,
} from '../shared/types.ts';
import { diffHotelMinutes, formatDurationCompact } from '../shared/time.ts';
import { loadConfig, sanitizeErrorMessage, type ServerConfig } from './config.ts';
import { HotelApiClient, HotelApiError } from './hotelApiClient.ts';
import { GeminiService } from './geminiService.ts';
import { EventSyncEngine } from './eventSyncEngine.ts';
import { HotelStateManager } from './stateManager.ts';
import { ExecutionLogger } from './executionLogger.ts';
import {
  validateAssignAction,
  validateCleanAction,
  validateRepairAction,
  validateReplyAction,
} from './decisionValidator.ts';
import { parsePreferencesHybrid } from './preferenceParser.ts';
import { optimizeCollectiveAllocations, scoreBookingRoomMatch, computeInventoryDemand } from './roomOptimizer.ts';
import { prioritizeCleaningJobs, prioritizeRepairJobs } from './resourceScheduler.ts';
import { analyzeMessageHybrid } from './communicationProcessor.ts';
import { analyzeNoticeDeterministic, analyzeNoticeHybrid, evaluateNoticeRoomObjectives } from './incidentController.ts';

export type SnapshotListener = (snapshot: HotelSnapshot) => void;

export interface ManualActionResult {
  ok: boolean;
  message: string;
  data?: unknown;
}

/**
 * Autonomous background StayPilot controller engine.
 * Runs independently of the browser dashboard lifecycle as a singleton.
 * Never auto-starts practice or final assessment runs on the Azzurro website.
 */
export class StayPilotController {
  private readonly config: ServerConfig;
  readonly api: HotelApiClient;
  readonly gemini: GeminiService;
  readonly eventSync: EventSyncEngine;
  readonly state: HotelStateManager;
  readonly logger: ExecutionLogger;

  private engineMode: EngineMode = 'idle';
  private rulesOnly = false;
  private loopTimer: ReturnType<typeof setTimeout> | null = null;
  private tickInProgress = false;
  private lastEventPollAt?: string;
  private lastReportSyncAt?: string;
  private lastBookingsSyncWallMs = 0;
  private lastRoomsSyncWallMs = 0;
  private lastRoomsSyncHotelTime = '--:--';
  private lastRecommendedAllocations: RoomAllocationDecision[] = [];

  private readonly listeners = new Set<SnapshotListener>();
  private readonly enrichmentInFlight = new Set<string>();
  // Mutex serializing room-mutating API calls (assign, clean, repair) so they cannot race on the same room
  private roomMutationChain: Promise<void> = Promise.resolve();
  private lastFreshRoomsCheckWallMs = 0;
  private lastBookingsRefreshAttemptWallMs = 0;
  private roomsRefreshInFlight: Promise<void> | null = null;
  private readonly lastWaitingBlockerLogged = new Map<string, string>();
  // Messages whose POST /reply returned an ambiguous outcome (timeout/502/504/exhausted 503) and must NOT be blindly retried
  private readonly uncertainReplyMessageIds = new Set<string>();
  // Bounded retry counter for explicit HTTP 503 ("hotel system is not responding") on POST /reply
  private readonly replyRetryCounts = new Map<string, number>();

  constructor(opts?: {
    config?: ServerConfig;
    api?: HotelApiClient;
    gemini?: GeminiService;
    persistLogs?: boolean;
    rulesOnly?: boolean;
    runLabel?: string;
  }) {
    this.config = opts?.config ?? loadConfig();
    this.api = opts?.api ?? HotelApiClient.fromConfig(this.config);
    this.gemini = opts?.gemini ?? new GeminiService(this.config.geminiApiKey, this.config.geminiTimeoutMs);
    this.eventSync = new EventSyncEngine();
    this.state = new HotelStateManager();
    this.rulesOnly = Boolean(opts?.rulesOnly);
    this.logger = new ExecutionLogger({
      logDir: this.config.logDir,
      runLabel: opts?.runLabel ?? 'staypilot',
      persistToDisk: opts?.persistLogs ?? true,
    });

    if (!this.api.isConfigured) {
      this.logger.log({
        hotelTime: '--:--',
        category: 'engine',
        action: 'Configuration check',
        source: 'system',
        status: 'warning',
        reason: 'HOTEL_API_KEY is not set in environment variables. Configure it before starting automation.',
      });
    }
  }

  subscribe(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // Ignore disconnected listener errors
      }
    }
  }

  setRulesOnly(rulesOnly: boolean): void {
    this.rulesOnly = Boolean(rulesOnly);
    this.logger.log({
      hotelTime: this.state.hotelTime,
      category: 'engine',
      action: rulesOnly ? 'Switched to rules-only mode' : 'Switched to hybrid Gemini + rules mode',
      source: 'manual',
      status: 'info',
      reason: rulesOnly
        ? 'All NLP interpretation and replies will use deterministic rules only.'
        : this.gemini.isAvailable
          ? 'Deterministic rules run first; Gemini enhances nuanced comments, replies, and notices.'
          : 'GEMINI_API_KEY unavailable — falling back automatically to deterministic rules.',
    });
    this.emit();
  }

  /**
   * Manually polls all 4 documented read-only GET endpoints without starting automation
   * and without executing any POST requests.
   */
  async syncOnce(): Promise<ManualActionResult> {
    if (!this.api.isConfigured) {
      const msg = 'HOTEL_API_KEY is not configured on the server. Add it to Secrets or .env and restart.';
      this.logger.log({
        hotelTime: this.state.hotelTime,
        category: 'api_error',
        action: 'Connectivity check failed',
        source: 'system',
        status: 'error',
        reason: msg,
      });
      this.emit();
      return { ok: false, message: msg };
    }

    const errors: string[] = [];
    let anySuccess = false;
    let detectedDayFinished = false;
    let detectedNoActiveDay = false;
    let detectedAuthFail = false;
    let detectedRateLimit = false;
    let detectedBackendUnavailable = false;
    let detectedNetworkError = false;

    const recordErr = (endpoint: string, err: unknown) => {
      const msg = sanitizeErrorMessage(err, [this.config.hotelApiKey]);
      const isExpectedInactive =
        err instanceof HotelApiError &&
        (err.connectionState === 'no_active_day' || err.connectionState === 'day_finished');
      if (err instanceof HotelApiError) {
        if (err.connectionState === 'day_finished') detectedDayFinished = true;
        if (err.connectionState === 'no_active_day') detectedNoActiveDay = true;
        if (err.connectionState === 'auth_failed') detectedAuthFail = true;
        if (err.connectionState === 'rate_limited') detectedRateLimit = true;
        if (err.connectionState === 'backend_unavailable') detectedBackendUnavailable = true;
        if (err.connectionState === 'network_error') detectedNetworkError = true;
      }
      errors.push(msg);
      this.logger.log({
        hotelTime: this.state.hotelTime,
        category: 'api_error',
        action: `Sync ${endpoint} ${isExpectedInactive ? 'inactive' : 'failed'}`,
        source: 'system',
        status: isExpectedInactive ? 'warning' : 'error',
        reason: msg,
        endpoint,
      });
    };

    try {
      const statusRaw = await this.api.getStatus();
      const statusRes = this.state.applyStatusResponse(statusRaw);
      if (statusRes.newSessionDetected) {
        this.resetForNewSession(`New hotel day detected at ${statusRes.hotelTime} (previous state cleared cleanly).`);
        this.state.applyStatusResponse(statusRaw);
      }
      if (statusRes.finished) {
        detectedDayFinished = true;
      }
      anySuccess = true;
    } catch (err) {
      recordErr('GET /status', err);
    }

    try {
      const roomsRaw = await this.api.getRooms();
      this.state.applyRoomsResponse(roomsRaw);
      this.lastRoomsSyncWallMs = Date.now();
      this.lastRoomsSyncHotelTime = this.state.hotelTime;
      this.lastFreshRoomsCheckWallMs = this.lastRoomsSyncWallMs;
      anySuccess = true;
    } catch (err) {
      recordErr('GET /rooms', err);
    }

    try {
      const bookingsRaw = await this.api.getBookings();
      this.state.applyBookingsReport(bookingsRaw);
      this.lastBookingsSyncWallMs = Date.now();
      this.lastReportSyncAt = new Date().toISOString();
      this.api.recordReconciliation();
      anySuccess = true;
    } catch (err) {
      recordErr('GET /bookings', err);
    }

    try {
      await this.pollEventsAndEnrich();
      anySuccess = true;
    } catch (err) {
      recordErr(`GET /events?after=${this.eventSync.getCursor()}`, err);
    }

    // If the hotel day is over (410), mark finished and stop any active loop cleanly
    if (detectedDayFinished) {
      this.state.runDayFinished = true;
      if (this.loopTimer) {
        clearTimeout(this.loopTimer);
        this.loopTimer = null;
      }
      if (this.engineMode === 'running') {
        this.engineMode = 'finished';
      }
    } else if (errors.length === 0 && !this.state.runDayFinished && this.engineMode === 'finished') {
      // Fresh active session detected on manual Sync Now — return cleanly to standby without auto-starting
      this.engineMode = 'idle';
    }

    if (anySuccess) {
      this.lastRecommendedAllocations = optimizeCollectiveAllocations({
        waitingGuests: this.state.getWaitingQueue(),
        upcomingArrivals: this.state.getUpcomingArrivals(),
        rooms: Array.from(this.state.rooms.values()),
        allBookings: Array.from(this.state.bookings.values()),
        hotelTime: this.state.hotelTime,
      });
      this.logger.log({
        hotelTime: this.state.hotelTime,
        category: 'reconcile',
        action: detectedDayFinished
          ? 'Connected — previous hotel day finished'
          : 'Read-only API sync completed',
        source: 'system',
        status: detectedDayFinished || errors.length > 0 ? 'warning' : 'success',
        reason: detectedDayFinished
          ? `API authenticated at ${this.state.hotelTime}, but the previous hotel day is over (HTTP 410). Start a new practice or final run, then click Sync Now.`
          : errors.length > 0
            ? `Synced partial state at ${this.state.hotelTime}; ${errors.length} endpoint(s) reported errors.`
            : `Synced /status, /rooms, /bookings, and /events at ${this.state.hotelTime}.`,
      });
      this.emit();
      return {
        ok: errors.length === 0 && !detectedDayFinished,
        message: detectedDayFinished
          ? `Connected to Azzurro Hotels API (${this.state.hotelTime}), but the previous hotel day is finished (HTTP 410). Start a new run, then click Sync Now.`
          : errors.length === 0
            ? `Connected and synced live hotel state at ${this.state.hotelTime}.`
            : `Partial sync at ${this.state.hotelTime}: ${errors[0]}`,
      };
    }

    this.emit();
    const summaryMsg = detectedAuthFail
      ? `Authentication failed: ${errors[0]}`
      : detectedDayFinished
        ? 'Connected to Azzurro Hotels API, but the previous hotel day is finished (HTTP 410). Start a new practice or final run, then click Sync Now.'
        : detectedNoActiveDay
          ? 'Connected to Azzurro Hotels API, but no active hotel day is running (HTTP 409). Start a practice or final run on your interview page, then click Sync Now.'
          : detectedRateLimit
            ? `Rate limited by Azzurro Hotels API: ${errors[0]}`
            : detectedBackendUnavailable
              ? `Azzurro Hotels backend unavailable: ${errors[0]}`
              : detectedNetworkError
                ? `Network error reaching Azzurro Hotels API: ${errors[0]}`
                : errors[0] || 'Unable to reach Azzurro Hotels API.';

    return { ok: false, message: summaryMsg };
  }

  start(): ManualActionResult {
    if (this.engineMode === 'running') {
      return { ok: true, message: 'Automation engine is already running (singleton guard).' };
    }
    if (!this.api.isConfigured) {
      return {
        ok: false,
        message: 'Cannot start automation: HOTEL_API_KEY is not set on the server.',
      };
    }

    this.engineMode = 'running';
    this.logger.log({
      hotelTime: this.state.hotelTime,
      category: 'engine',
      action: 'Automation started',
      source: 'manual',
      status: 'info',
      reason: `Autonomous engine started in ${this.rulesOnly ? 'rules-only' : 'hybrid Gemini + rules'} mode. Rate cap ${this.api.getHealthStats().currentRpsCap} req/s.`,
    });
    this.emit();
    this.scheduleNextTick(50);
    return { ok: true, message: 'StayPilot autonomous engine started.' };
  }

  stop(reason = 'Stopped by operator'): ManualActionResult {
    if (this.loopTimer) {
      clearTimeout(this.loopTimer);
      this.loopTimer = null;
    }
    if (this.engineMode !== 'finished') {
      this.engineMode = 'paused';
    }
    this.logger.log({
      hotelTime: this.state.hotelTime,
      category: 'engine',
      action: 'Automation paused',
      source: 'manual',
      status: 'info',
      reason,
    });
    this.emit();
    return { ok: true, message: reason };
  }

  private resetForNewSession(reason: string): void {
    this.eventSync.reset();
    this.state.reset();
    this.lastBookingsSyncWallMs = 0;
    this.lastBookingsRefreshAttemptWallMs = 0;
    this.lastRoomsSyncWallMs = 0;
    this.lastRoomsSyncHotelTime = '--:--';
    this.lastEventPollAt = undefined;
    this.lastReportSyncAt = undefined;
    this.lastRecommendedAllocations = [];
    this.enrichmentInFlight.clear();
    this.uncertainReplyMessageIds.clear();
    this.replyRetryCounts.clear();
    this.lastWaitingBlockerLogged.clear();
    this.lastFreshRoomsCheckWallMs = 0;
    this.roomsRefreshInFlight = null;
    this.logger.log({
      hotelTime: this.state.hotelTime,
      category: 'engine',
      action: 'New session state isolated',
      source: 'system',
      status: 'info',
      reason,
    });
  }

  resetSession(): ManualActionResult {
    this.stop('Session state reset by operator');
    this.resetForNewSession('Cleared local synchronized hotel state and reset event cursor to 0.');
    this.engineMode = 'idle';
    this.emit();
    return { ok: true, message: 'Local StayPilot session reset (cursor back to 0).' };
  }

  private scheduleNextTick(delayMs: number): void {
    if (this.loopTimer) clearTimeout(this.loopTimer);
    if (this.engineMode !== 'running') return;
    this.loopTimer = setTimeout(() => {
      void this.runTick();
    }, delayMs);
  }

  private async runTick(): Promise<void> {
    if (this.engineMode !== 'running' || this.tickInProgress) return;
    this.tickInProgress = true;
    try {
      await this.executeCycle();
    } catch (err) {
      const msg = sanitizeErrorMessage(err, [this.config.hotelApiKey]);
      this.logger.log({
        hotelTime: this.state.hotelTime,
        category: 'api_error',
        action: 'Controller cycle error',
        source: 'system',
        status: 'error',
        reason: msg,
      });
    } finally {
      this.tickInProgress = false;
      this.emit();
      if (this.engineMode === 'running') {
        this.scheduleNextTick(1500);
      }
    }
  }

  /**
   * Executes one full observe -> reconcile -> prioritize -> validate -> act cycle.
   * Each phase is isolated so a transient error in one phase never starves other tasks.
   * Exposed publicly so automated tests can deterministically step the engine!
   */
  async executeCycle(): Promise<void> {
    let abortCycle = false;
    const runPhase = async (phase: string, fn: () => Promise<void>) => {
      if (abortCycle || this.state.runDayFinished) return;
      try {
        await fn();
      } catch (err) {
        if (err instanceof HotelApiError) {
          if (err.connectionState === 'day_finished') {
            this.state.runDayFinished = true;
            abortCycle = true;
            return;
          }
          if (err.connectionState === 'no_active_day' || err.connectionState === 'auth_failed') {
            abortCycle = true;
            return;
          }
        }
        const msg = sanitizeErrorMessage(err, [this.config.hotelApiKey]);
        this.logger.log({
          hotelTime: this.state.hotelTime,
          category: 'api_error',
          action: `Cycle phase ${phase} error (continuing)`,
          source: 'system',
          status: 'warning',
          reason: msg,
        });
      }
    };

    await runPhase('reconcileState', () => this.reconcileState(false));

    if (this.state.runDayFinished) {
      this.engineMode = 'finished';
      if (this.loopTimer) {
        clearTimeout(this.loopTimer);
        this.loopTimer = null;
      }
      this.logger.log({
        hotelTime: this.state.hotelTime,
        category: 'engine',
        action: 'Hotel day finished — automation stopped',
        source: 'system',
        status: 'success',
        reason: 'API confirmed the operating day has ended. Stopping automated dispatching.',
      });
      return;
    }

    await runPhase('pollEventsAndEnrich', () => this.pollEventsAndEnrich());

    // Execute prioritized tasks strictly according to deadlines, safety, and capacity
    // 1. Safety-critical guest replies (30m SLA)
    await runPhase('safetyReplies', () => this.processPendingReplies({ safetyOnly: true }));

    // 2. Active incident notice actions (validated restrictions, repairs, cleans)
    await runPhase('incidentPlans', () => this.executeIncidentPlans());

    // 3. Predictive collective room allocation for waiting arrived guests (30m SLA)
    await runPhase('roomAllocations', () => this.processRoomAllocations());

    // 4. Maintenance scheduling (1 repair person, 45m, 2h SLA — safety first)
    await runPhase('maintenanceQueue', () => this.processMaintenanceQueue());

    // 5. Deadline-based housekeeping scheduling (2 cleaners, 30m, 4h SLA)
    await runPhase('housekeepingQueue', () => this.processHousekeepingQueue());

    // 6. Normal guest replies (2h SLA)
    await runPhase('normalReplies', () => this.processPendingReplies({ safetyOnly: false }));
  }

  private async withRoomMutationLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.roomMutationChain;
    this.roomMutationChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async ensureFreshRooms(maxAgeMs = 1_200): Promise<void> {
    const nowWall = Date.now();
    const hotelTimeChanged =
      this.state.hotelTime !== '--:--' && this.state.hotelTime !== this.lastRoomsSyncHotelTime;
    if (!hotelTimeChanged && nowWall - this.lastFreshRoomsCheckWallMs < maxAgeMs) return;
    if (this.roomsRefreshInFlight) {
      await this.roomsRefreshInFlight;
      return;
    }
    this.roomsRefreshInFlight = (async () => {
      try {
        const roomsRaw = await this.api.getRooms();
        this.state.applyRoomsResponse(roomsRaw);
        const doneWall = Date.now();
        this.lastRoomsSyncWallMs = doneWall;
        this.lastRoomsSyncHotelTime = this.state.hotelTime;
        this.lastFreshRoomsCheckWallMs = doneWall;
      } catch {
        // Keep last known authoritative snapshot if transient GET fails
      } finally {
        this.roomsRefreshInFlight = null;
      }
    })();
    await this.roomsRefreshInFlight;
  }

  private getNoticeDeadlinesByRoom(): Map<string, string> {
    const map = new Map<string, string>();
    for (const n of this.state.incidents.values()) {
      if (n.status === 'resolved' || !n.deadline) continue;
      if (!n.requiredStates.includes('clean_and_ready') && !n.requiredStates.includes('repaired')) continue;
      for (const code of n.affectedRooms) {
        const prev = map.get(code);
        if (!prev || n.deadline < prev) {
          map.set(code, n.deadline);
        }
      }
      if (n.requiredStates.includes('empty_floor')) {
        for (const f of n.affectedFloors) {
          for (let u = 1; u <= HOTEL_CONSTANTS.ROOMS_PER_FLOOR; u += 1) {
            const code = `${f}0${u}`;
            const prev = map.get(code);
            if (!prev || n.deadline < prev) map.set(code, n.deadline);
          }
        }
      }
    }
    return map;
  }

  private async reconcileState(forceAll: boolean): Promise<void> {
    try {
      const statusRaw = await this.api.getStatus();
      const statusRes = this.state.applyStatusResponse(statusRaw);
      if (statusRes.newSessionDetected) {
        this.resetForNewSession(`New hotel day detected at ${statusRes.hotelTime} (previous state cleared cleanly).`);
        this.state.applyStatusResponse(statusRaw);
      }
    } catch (err) {
      if (err instanceof HotelApiError && err.connectionState === 'day_finished') {
        this.state.runDayFinished = true;
        return;
      }
      if (err instanceof HotelApiError && err.connectionState === 'no_active_day') {
        this.stop('Connected to API, but no active hotel day is running (HTTP 409).');
        throw err;
      }
      throw err;
    }

    // Do NOT poll /rooms or /bookings after the hotel day has finished (avoids HTTP 410 loop)
    if (this.state.runDayFinished) {
      return;
    }

    const nowWall = Date.now();
    const hotelTimeChanged =
      this.state.hotelTime !== '--:--' && this.state.hotelTime !== this.lastRoomsSyncHotelTime;
    try {
      if (forceAll || hotelTimeChanged || nowWall - this.lastRoomsSyncWallMs >= 3_500) {
        const roomsRaw = await this.api.getRooms();
        this.state.applyRoomsResponse(roomsRaw);
        this.lastRoomsSyncWallMs = nowWall;
        this.lastRoomsSyncHotelTime = this.state.hotelTime;
        this.lastFreshRoomsCheckWallMs = nowWall;
      }

      const unresolvedWaiting = this.state.getWaitingQueue().some((b) => !b.roomTypeKnown);
      // A whole 30-hotel-minute waiting window is only ~22.5 real seconds in practice.
      // Bound extra booking refreshes, but don't wait twenty seconds when arrivals lack data.
      if (forceAll || nowWall - this.lastBookingsSyncWallMs >= (unresolvedWaiting ? 3_000 : 20_000)) {
        const bookingsRaw = await this.api.getBookings();
        this.state.applyBookingsReport(bookingsRaw);
        this.lastBookingsSyncWallMs = nowWall;
        this.lastReportSyncAt = new Date().toISOString();
        this.api.recordReconciliation();
      }
    } catch (err) {
      if (err instanceof HotelApiError && err.connectionState === 'day_finished') {
        this.state.runDayFinished = true;
        return;
      }
      if (err instanceof HotelApiError && err.connectionState === 'no_active_day') {
        this.stop('Connected to API, but no active hotel day is running (HTTP 409).');
        throw err;
      }
      throw err;
    }
  }

  private async pollEventsAndEnrich(): Promise<void> {
    const { newEvents, duplicates, partialError, partialFailure } = await this.eventSync.pollNewEvents(this.api);
    if (partialError) this.logger.log({ hotelTime: this.state.hotelTime, category: 'api_error', action: 'Partial event page recovery', source: 'system', status: 'warning', reason: partialError });
    this.lastEventPollAt = new Date().toISOString();

    if (duplicates > 0) {
      this.logger.log({
        hotelTime: this.state.hotelTime,
        category: 'event',
        action: `Skipped ${duplicates} duplicate event(s)`,
        source: 'system',
        status: 'info',
        reason: 'Event deduplication prevented reprocessing already-seen event IDs/cursors.',
      });
    }

    const bookingsToEnrich: BookingInfo[] = [];
    const messagesToEnrich: GuestMessage[] = [];
    const noticesToPlan: Array<{ noticeId: string; text: string; hotelTime: string; occurredAt?: string }> = [];
    let needsBookingsRefresh = false;

    for (const evt of newEvents) {
      const result = this.state.applyEvent(evt);
      this.logger.log({
        hotelTime: this.state.hotelTime,
        category: 'event',
        action: String(evt.type || evt.event_type || 'event'),
        source: 'system',
        status: 'info',
        reason: result.summary,
      });
      if (result.bookingToParse) bookingsToEnrich.push(result.bookingToParse);
      if (result.needsBookingsRefresh) needsBookingsRefresh = true;
      if (result.messageToAnalyze) messagesToEnrich.push(result.messageToAnalyze);
      if (result.noticeToPlan) noticesToPlan.push(result.noticeToPlan);
    }

    // If an arrived/changed booking lacks room_type or guest_name, fetch GET /bookings with bounded cooldown
    // so stale hourly reports don't burn rate-limit budget or block other valid guests.
    const nowWall = Date.now();
    if (needsBookingsRefresh && nowWall - this.lastBookingsRefreshAttemptWallMs >= 8_000) {
      this.lastBookingsRefreshAttemptWallMs = nowWall;
      try {
        const bookingsRaw = await this.api.getBookings();
        this.state.applyBookingsReport(bookingsRaw);
        this.lastBookingsSyncWallMs = Date.now();
        this.lastReportSyncAt = new Date().toISOString();
        this.api.recordReconciliation();
      } catch {
        // Retry next cooldown window; validateAssignAction will guard unknown room_type!
      }
    }

    if (partialFailure instanceof HotelApiError && ['day_finished', 'no_active_day', 'auth_failed'].includes(partialFailure.connectionState)) {
      throw partialFailure;
    }

    // Plan notices immediately with deterministic plan FIRST (so rooms lock instantly even if Gemini is slow!)
    for (const n of noticesToPlan) {
      const detIncident = analyzeNoticeDeterministic({
        noticeId: n.noticeId,
        text: n.text,
        hotelTime: n.hotelTime,
        occurredAt: n.occurredAt,
        rooms: Array.from(this.state.rooms.values()),
        bookings: Array.from(this.state.bookings.values()),
      });
      this.state.incidents.set(detIncident.noticeId, detIncident);
      // Reserve affected rooms immediately before any async Gemini call
      for (const code of detIncident.affectedRooms) {
        this.state.reserveRoomForNotice(code, detIncident.noticeId, `Reserved for notice ${detIncident.noticeId}`, detIncident.holdUntil ?? detIncident.deadline);
      }
      this.logger.log({
        hotelTime: this.state.hotelTime,
        category: 'incident',
        action: `Notice planned (${detIncident.noticeId})`,
        source: detIncident.planSource,
        status: detIncident.severity === 'critical' ? 'warning' : 'info',
        reason: `${detIncident.summary} · ${detIncident.actions.length} step(s) generated${detIncident.requiresManualIntervention ? ' · Manual review advised' : ''}`,
      });

      // Enhance asynchronously with Gemini so slow/unavailable Gemini never stalls core hotel operations
      if (!this.rulesOnly && this.gemini.isAvailable) {
        void this.enrichNoticeAsync(n);
      }
    }

    // Enrich booking comments asynchronously (deterministic rules are already active immediately!)
    for (const b of bookingsToEnrich) {
      if (!this.rulesOnly && this.gemini.isAvailable) {
        void this.enrichBookingAsync(b);
      }
    }

    // Enrich guest messages asynchronously (deterministic analysis is already set immediately!)
    for (const msg of messagesToEnrich) {
      if (!this.rulesOnly && this.gemini.isAvailable) {
        void this.enrichMessageAsync(msg);
      }
    }
  }

  private async enrichNoticeAsync(n: { noticeId: string; text: string; hotelTime: string; occurredAt?: string }): Promise<void> {
    const key = `ntc:${n.noticeId}`;
    if (this.enrichmentInFlight.has(key)) return;
    this.enrichmentInFlight.add(key);
    try {
      const enhanced = await analyzeNoticeHybrid({
        noticeId: n.noticeId,
        text: n.text,
        hotelTime: n.hotelTime,
        occurredAt: n.occurredAt,
        rooms: Array.from(this.state.rooms.values()),
        bookings: Array.from(this.state.bookings.values()),
        messages: Array.from(this.state.messages.values()),
        gemini: this.gemini,
        rulesOnly: this.rulesOnly,
      });
      const existing = this.state.incidents.get(n.noticeId);
      if (existing && existing.status !== 'resolved') {
        // Merge AI findings without losing already-executed steps or reverting verified reservations
        existing.planSource = enhanced.planSource;
        existing.affectedRooms = Array.from(new Set([...existing.affectedRooms, ...enhanced.affectedRooms]));
        existing.affectedFloors = Array.from(new Set([...existing.affectedFloors, ...enhanced.affectedFloors]));
        existing.requiredStates = Array.from(new Set([...existing.requiredStates, ...enhanced.requiredStates]));
        existing.prohibitedOperations = Array.from(new Set([...existing.prohibitedOperations, ...enhanced.prohibitedOperations]));
        if (!existing.deadline && enhanced.deadline) existing.deadline = enhanced.deadline;
        if (!existing.holdUntil && enhanced.holdUntil) existing.holdUntil = enhanced.holdUntil;
        if (enhanced.summary) existing.summary = enhanced.summary;
        if (enhanced.manualAlertReason && !existing.manualAlertReason) existing.manualAlertReason = enhanced.manualAlertReason;
        if (enhanced.actions.length > existing.actions.length && existing.actions.every((a) => a.status === 'pending' || a.status === 'verified' || a.status === 'needs_manual')) {
          existing.actions = enhanced.actions;
        }
        for (const code of existing.affectedRooms) {
          this.state.reserveRoomForNotice(code, existing.noticeId, `Reserved for notice ${existing.noticeId}`, existing.holdUntil ?? existing.deadline);
        }
        this.emit();
      }
    } finally {
      this.enrichmentInFlight.delete(key);
    }
  }

  private async enrichBookingAsync(b: BookingInfo): Promise<void> {
    const key = `bk:${b.bookingId}`;
    if (this.enrichmentInFlight.has(key)) return;
    this.enrichmentInFlight.add(key);
    try {
      const parsed = await parsePreferencesHybrid(
        b.comment,
        b.stepFree,
        this.gemini,
        this.rulesOnly,
        b.roomTypeKnown ? b.requestedRoomType : undefined,
      );
      const current = this.state.bookings.get(b.bookingId);
      if (current && current.comment === b.comment && current.requestedRoomType === b.requestedRoomType && current.stepFree === b.stepFree) {
        current.preferences = parsed;
        this.state.recomputeBookingRequirements(current);
        this.emit();
      }
    } finally {
      this.enrichmentInFlight.delete(key);
    }
  }

  private async enrichMessageAsync(msg: GuestMessage): Promise<void> {
    const key = `msg:${msg.messageId}`;
    if (this.enrichmentInFlight.has(key)) return;
    this.enrichmentInFlight.add(key);
    try {
      const analysis = await analyzeMessageHybrid(
        msg,
        Array.from(this.state.rooms.values()),
        this.gemini,
        this.rulesOnly,
      );
      const current = this.state.messages.get(msg.messageId);
      if (current && !current.replied) {
        current.analysis = analysis;
        current.topics = analysis.topics;
        current.escalate = analysis.escalate;
        current.isSafety = analysis.isSafety;
        current.isRefund = analysis.isRefund;
        if (analysis.affectedRoom && !current.room) {
          current.room = analysis.affectedRoom;
        }
        if (analysis.mentionsBrokenEquipment && analysis.affectedRoom) {
          this.state.ensureMaintenanceTicket(
            analysis.affectedRoom,
            analysis.equipmentIssue || current.text.slice(0, 140),
            current.receivedAt,
            analysis.isSafety ? 'safety' : 'high',
            current.messageId,
          );
        }
        this.emit();
      }
    } finally {
      this.enrichmentInFlight.delete(key);
    }
  }

  /**
   * Executes notice dependency plans and continuously verifies live /rooms state.
   * NEVER marks a notice resolved simply because an action was dispatched!
   */
  private async executeIncidentPlans(): Promise<void> {
    for (const incident of this.state.incidents.values()) {
      if (incident.status === 'resolved') continue;

      const stepMap = new Map(incident.actions.map((s) => [s.stepId, s]));
      let needsManual = false;
      let anyPending = false;

      // Always keep target rooms locked/reserved while notice is active/verifying
      if (incident.requiredStates.includes('empty_floor')) {
        for (const f of incident.affectedFloors) {
          this.state.blockFloorForIncident(f, `Reserved for notice ${incident.noticeId}`);
        }
      }
      for (const code of incident.affectedRooms) {
        this.state.reserveRoomForNotice(
          code,
          incident.noticeId,
          `Reserved for notice ${incident.noticeId}${incident.deadline ? ` (due ${incident.deadline})` : ''}`,
          incident.holdUntil ?? incident.deadline,
        );
      }

      for (const step of incident.actions) {
        if (step.status === 'verified' || step.status === 'skipped') continue;
        if (!step.validated) {
          step.status = 'skipped';
          continue;
        }
        // Check dependency gate before running step
        if (step.dependsOnStepId) {
          const dep = stepMap.get(step.dependsOnStepId);
          if (dep && dep.status !== 'verified' && dep.status !== 'executed') {
            anyPending = true;
            continue;
          }
        }

        if (step.actionType === 'restrict_floor' && typeof step.payload?.floor === 'number') {
          this.state.blockFloorForIncident(step.payload.floor, String(step.payload.reason || incident.summary));
          step.status = 'verified';
          step.executedAt = this.state.hotelTime;
          step.resultMessage = `Floor ${step.payload.floor} locked against new assignments.`;
        } else if (step.actionType === 'restrict_room' && typeof step.payload?.room === 'string') {
          this.state.reserveRoomForNotice(
            step.payload.room,
            incident.noticeId,
            String(step.payload.reason || incident.summary),
            typeof step.payload.until === 'string' ? step.payload.until : incident.holdUntil ?? incident.deadline,
          );
          step.status = 'verified';
          step.executedAt = this.state.hotelTime;
          step.resultMessage = `Room ${step.payload.room} reserved/locked for notice ${incident.noticeId}.`;
        } else if (step.actionType === 'relocate' && typeof step.payload?.room === 'string') {
          const targetRoom = this.state.rooms.get(step.payload.room);
          if (!targetRoom || (!targetRoom.occupied && !targetRoom.occupiedBy && !targetRoom.currentBookingId)) {
            step.status = 'verified';
            step.resultMessage = `Room ${step.payload.room} is now vacant.`;
            continue;
          }
          const occupantId =
            (typeof step.payload.bookingId === 'string' ? step.payload.bookingId : undefined) ??
            targetRoom.occupiedBy ??
            targetRoom.currentBookingId;
          const booking = occupantId ? this.state.bookings.get(occupantId) : undefined;
          if (!booking) {
            step.status = 'needs_manual';
            step.resultMessage = `Room ${step.payload.room} is occupied by ${occupantId ?? 'unknown guest'}, but booking details are missing — refresh /bookings or relocate manually.`;
            needsManual = true;
            continue;
          }
          this.state.recomputeBookingRequirements(booking);
          if (!booking.roomTypeKnown) {
            anyPending = true;
            step.resultMessage = `Awaiting booking room_type for ${booking.bookingId} before safe relocation.`;
            continue;
          }

          // Find best valid clean unoccupied replacement room (excluding notice-reserved rooms)
          const allRooms = Array.from(this.state.rooms.values());
          const allBookings = Array.from(this.state.bookings.values());
          const demand = computeInventoryDemand(allRooms, this.state.getUpcomingArrivals(), this.state.getWaitingQueue());
          const replacementCandidates = allRooms
            .filter((r) => r.room !== targetRoom.room && !r.reservedByNoticeId)
            .map((r) => {
              const check = validateAssignAction({
                booking,
                room: r,
                rooms: allRooms,
                bookings: allBookings,
                allowRelocation: true,
              });
              if (!check.valid) return null;
              return scoreBookingRoomMatch({ ...booking, assignedRoom: undefined }, r, allRooms, allBookings, demand);
            })
            .filter((c): c is NonNullable<typeof c> => Boolean(c))
            .sort((a, b) => b.score - a.score);

          if (replacementCandidates.length === 0) {
            step.status = 'needs_manual';
            step.resultMessage = `No suitable clean vacant replacement room currently available to relocate ${booking.guestName} (${booking.bookingId}) from Room ${targetRoom.room}.`;
            needsManual = true;
            anyPending = true;
            continue;
          }

          const chosen = replacementCandidates[0];
          const res = await this.performAssign(
            booking.bookingId,
            chosen.room,
            `Notice ${incident.noticeId} relocation from Room ${targetRoom.room} -> Room ${chosen.room}`,
            incident.planSource,
            true,
          );
          if (res.ok) {
            step.status = 'verified';
            step.executedAt = this.state.hotelTime;
            step.resultMessage = `Relocated ${booking.guestName} (${booking.bookingId}) from Room ${targetRoom.room} to Room ${chosen.room}.`;
          } else {
            anyPending = true;
            step.resultMessage = res.message;
          }
        } else if (step.actionType === 'repair' && typeof step.payload?.room === 'string') {
          const rm = this.state.rooms.get(step.payload.room);
          if (rm && !rm.needsRepair && !rm.repairing) {
            step.status = 'verified';
            step.resultMessage = `Room ${step.payload.room} verified repaired / no fault.`;
          } else {
            this.state.ensureMaintenanceTicket(
              step.payload.room,
              incident.summary,
              incident.receivedAt,
              incident.severity === 'critical' ? 'safety' : 'high',
            );
            step.status = rm?.repairing ? 'in_progress' : 'executed';
            step.executedAt = this.state.hotelTime;
            step.resultMessage = `Repair ticket active for Room ${step.payload.room}.`;
            anyPending = true;
          }
        } else if (step.actionType === 'clean' && typeof step.payload?.room === 'string') {
          const rm = this.state.rooms.get(step.payload.room);
          if (!rm) {
            step.status = 'failed';
            step.resultMessage = `Room ${step.payload.room} not found.`;
            continue;
          }
          if (rm.occupied || rm.occupiedBy || rm.currentBookingId) {
            anyPending = true;
            step.status = 'pending';
            step.resultMessage = `Waiting for Room ${rm.room} to become vacant before cleaning.`;
            continue;
          }
          if (!rm.dirty && !rm.cleaning && !rm.cleanerInside) {
            step.status = 'verified';
            step.resultMessage = `Room ${rm.room} verified clean and unoccupied.`;
            continue;
          }
          if (rm.cleaning || rm.cleanerInside) {
            step.status = 'in_progress';
            step.resultMessage = `Cleaner currently inside Room ${rm.room}.`;
            anyPending = true;
            continue;
          }
          // NEVER pass forceClean=true — pre-clean validator strictly enforces vacant + dirty + <=2 cleaners!
          const res = await this.performClean(
            rm.room,
            `Notice ${incident.noticeId}: clean required room before ${incident.deadline ?? 'deadline'}`,
            incident.planSource,
            false,
          );
          if (res.ok) {
            step.status = 'in_progress';
            step.executedAt = this.state.hotelTime;
            step.resultMessage = res.message;
            anyPending = true;
          } else {
            anyPending = true;
            step.resultMessage = res.message;
          }
        } else if (step.actionType === 'assign' && typeof step.payload?.bookingId === 'string' && typeof step.payload?.room === 'string') {
          const res = await this.performAssign(
            step.payload.bookingId,
            step.payload.room,
            `Notice ${incident.noticeId}: ${step.description}`,
            incident.planSource,
            true,
          );
          if (res.ok) {
            step.status = 'verified';
            step.executedAt = this.state.hotelTime;
            step.resultMessage = res.message;
          } else {
            step.status = 'needs_manual';
            needsManual = true;
            step.resultMessage = res.message;
          }
        } else if (step.actionType === 'manual_alert') {
          // Clear relocation manual alert if all relocate steps actually succeeded!
          const unresolvedRelocates = incident.actions.some((s) => s.actionType === 'relocate' && s.status !== 'verified');
          if (incident.affectedRooms.length > 0 && !unresolvedRelocates && /relocat/i.test(step.description)) {
            step.status = 'verified';
            step.resultMessage = 'All affected occupied rooms verified vacant.';
          } else {
            step.status = 'needs_manual';
            needsManual = true;
          }
        }
      }

      // Live verification against authoritative /rooms state!
      const evalRes = evaluateNoticeRoomObjectives(incident, Array.from(this.state.rooms.values()), this.state.hotelTime);
      incident.roomObjectives = evalRes.objectives;
      incident.conditionsVerified = evalRes.allSatisfied;
      if (evalRes.blockers.length > 0) {
        incident.manualAlertReason = evalRes.blockers.join(' · ');
      }

      if (evalRes.allSatisfied) {
        incident.requiresManualIntervention = false;
        if (incident.holdUntil && !evalRes.holdWindowElapsed) {
          incident.status = 'verified_hold';
        } else if (evalRes.holdWindowElapsed || !incident.deadline) {
          incident.status = 'resolved';
          this.state.releaseNoticeReservations(incident.noticeId);
          this.logger.log({
            hotelTime: this.state.hotelTime,
            category: 'incident',
            action: `Notice ${incident.noticeId} verified & resolved`,
            source: 'system',
            status: 'success',
            reason: `All required room conditions verified against live /rooms state${incident.holdUntil ? ` through hold end ${incident.holdUntil}` : ''}.`,
          });
        } else {
          incident.status = 'verified_hold';
        }
      } else {
        incident.requiresManualIntervention = needsManual || (evalRes.holdWindowElapsed && !evalRes.allSatisfied);
        incident.status = incident.requiresManualIntervention ? 'needs_manual' : anyPending ? 'mitigating' : 'active';
      }
    }
  }

  private async processRoomAllocations(): Promise<void> {
    const waiting = this.state.getWaitingQueue();
    // Recompute effective requirements for every waiting guest before optimizing
    for (const b of waiting) {
      this.state.recomputeBookingRequirements(b);
    }
    const upcoming = this.state.getUpcomingArrivals();
    const decisions = optimizeCollectiveAllocations({
      waitingGuests: waiting,
      upcomingArrivals: upcoming,
      rooms: Array.from(this.state.rooms.values()),
      allBookings: Array.from(this.state.bookings.values()),
      hotelTime: this.state.hotelTime,
    });
    this.lastRecommendedAllocations = decisions;

    for (const decision of decisions) {
      const result = await this.performAssign(decision.bookingId, decision.room, decision.reason, 'rule', false);
      if (!result.ok) {
        this.logger.log({ hotelTime: this.state.hotelTime, category: 'assign', action: `Assignment not completed: ${decision.bookingId} -> ${decision.room}`, source: 'rule', status: 'warning', reason: result.message });
      }
    }

    // Log structured blocker diagnostics for any arrived guest still waiting unassigned
    const assignedIds = new Set(waiting.filter((b) => this.state.bookings.get(b.bookingId)?.assignedRoom).map((b) => b.bookingId));
    const allRooms = Array.from(this.state.rooms.values());
    for (const b of waiting) {
      if (b.assignedRoom || assignedIds.has(b.bookingId)) {
        this.lastWaitingBlockerLogged.delete(b.bookingId);
        continue;
      }
      let blocker = 'no_clean_matching_room';
      if (!b.roomTypeKnown) {
        blocker = 'room_type_unknown_awaiting_bookings_report';
      } else if (b.stepFree || b.preferences.mandatory.stepFree) {
        const f1Clean = allRooms.some((r) => r.floor === 1 && !r.occupied && !r.dirty && !r.cleaning && !r.repairing && !r.blocked);
        if (!f1Clean) blocker = 'step_free_floor1_no_clean_room';
      }
      if (this.lastWaitingBlockerLogged.get(b.bookingId) !== blocker) {
        this.lastWaitingBlockerLogged.set(b.bookingId, blocker);
        this.logger.log({
          hotelTime: this.state.hotelTime,
          category: 'validation',
          action: `Waiting guest unassigned: ${b.guestName} (${b.bookingId})`,
          source: 'system',
          status: 'warning',
          reason: `Blocker=${blocker} · minType=${b.effectiveMinRoomType ?? b.requestedRoomType} · stepFree=${b.stepFree}`,
        });
      }
    }
  }

  private async processMaintenanceQueue(): Promise<void> {
    const recs = prioritizeRepairJobs({
      tickets: Array.from(this.state.maintenanceTickets.values()),
      rooms: Array.from(this.state.rooms.values()),
      hotelTime: this.state.hotelTime,
      activeRepairCount: this.state.getActiveRepairCount(),
      pendingRepairRooms: this.state.pendingRepairRooms,
      noticeDeadlinesByRoom: this.getNoticeDeadlinesByRoom(),
    });

    for (const rec of recs) {
      if (this.state.getActiveRepairCount() >= HOTEL_CONSTANTS.MAX_REPAIR_STAFF) break;
      await this.performRepair(rec.room, rec.reason, 'rule', rec.ticketId, false);
    }
  }

  private async processHousekeepingQueue(): Promise<void> {
    const recs = prioritizeCleaningJobs({
      rooms: Array.from(this.state.rooms.values()),
      waitingQueue: this.state.getWaitingQueue(),
      upcomingArrivals: this.state.getUpcomingArrivals(),
      hotelTime: this.state.hotelTime,
      activeCleanersCount: this.state.getActiveCleanersCount(),
      pendingCleanRooms: this.state.pendingCleanRooms,
      noticeDeadlinesByRoom: this.getNoticeDeadlinesByRoom(),
    });

    for (const rec of recs) {
      if (this.state.getActiveCleanersCount() >= HOTEL_CONSTANTS.MAX_CLEANERS) break;
      await this.performClean(rec.room, rec.reason, 'rule', false);
    }
  }

  private async processPendingReplies(opts: { safetyOnly: boolean }): Promise<void> {
    const pending = Array.from(this.state.messages.values())
      .filter(
        (m) =>
          !m.replied &&
          !this.state.pendingReplyMessageIds.has(m.messageId) &&
          !this.uncertainReplyMessageIds.has(m.messageId),
      )
      .filter((m) => (opts.safetyOnly ? m.isSafety : true))
      .sort((a, b) => {
        if (a.isSafety !== b.isSafety) return a.isSafety ? -1 : 1;
        const am = diffHotelMinutes(this.state.hotelTime, a.deadline) ?? 999;
        const bm = diffHotelMinutes(this.state.hotelTime, b.deadline) ?? 999;
        return am - bm;
      });

    for (const msg of pending) {
      const analysis = msg.analysis;
      if (!analysis) continue;
      await this.performReply(
        msg.messageId,
        analysis.suggestedReply,
        analysis.topics,
        analysis.escalate,
        analysis.source,
        analysis.reasoning,
      );
    }
  }

  // ===== Validated Action Executors (Shared by Automation AND Manual Controls) =====

  async performAssign(
    bookingId: string,
    roomCode: string,
    reason: string,
    source: 'rule' | 'gemini_validated' | 'gemini_fallback' | 'manual',
    allowRelocation: boolean,
  ): Promise<ManualActionResult> {
    if (this.state.runDayFinished) {
      return { ok: false, message: 'Operating day has finished; writes are halted.' };
    }
    return this.withRoomMutationLock(async () => {
      if (this.state.runDayFinished) {
        return { ok: false, message: 'Operating day has finished; writes are halted.' };
      }
      if (this.state.pendingAssignBookingIds.has(bookingId) || this.state.pendingAssignRooms.has(roomCode)) {
        this.state.counters.duplicateActionsPrevented += 1;
        return { ok: false, message: `Assignment already in flight for ${bookingId} / room ${roomCode}.` };
      }

      if (this.lastRoomsSyncWallMs > 0) {
        await this.ensureFreshRooms(1_500);
      }

      const booking = this.state.bookings.get(bookingId);
      if (!allowRelocation && booking?.status === 'arrived' && (diffHotelMinutes(this.state.hotelTime, booking.waitDeadline) ?? 1) < 0) {
        return { ok: false, message: 'Guest waiting deadline has elapsed; assignment is no longer eligible.' };
      }
      if (booking) {
        this.state.recomputeBookingRequirements(booking);
      }
      const room = this.state.rooms.get(roomCode);
      const validation = validateAssignAction({
        booking,
        room,
        rooms: Array.from(this.state.rooms.values()),
        bookings: Array.from(this.state.bookings.values()),
        allowRelocation,
      });

      if (!validation.valid) {
        this.state.counters.validationRejections += 1;
        this.logger.log({
          hotelTime: this.state.hotelTime,
          category: 'validation',
          action: `Rejected assign ${bookingId} -> ${roomCode}`,
          source,
          status: 'rejected',
          reason: validation.reason,
        });
        return { ok: false, message: validation.reason };
      }

      this.state.pendingAssignBookingIds.add(bookingId);
      this.state.pendingAssignRooms.add(roomCode);
      try {
        const { data, latencyMs } = await this.api.assignRoom(bookingId, roomCode);
        const isUpgrade = Boolean(booking && room && booking.requestedRoomType !== room.roomType);
        const isStepFreeF1 = Boolean(booking && room && (booking.stepFree || booking.preferences.mandatory.stepFree) && room.floor === 1);
        this.state.recordAssignSuccess(bookingId, roomCode, isUpgrade, isStepFreeF1);
        this.logger.log({
          hotelTime: this.state.hotelTime,
          category: 'assign',
          action: `Assigned ${booking?.guestName ?? bookingId} (${bookingId}) -> Room ${roomCode}`,
          source,
          status: 'success',
          reason,
          payloadSummary: `booking_id=${bookingId}, room=${roomCode}`,
          latencyMs,
          endpoint: 'POST /assign',
        });
        this.emit();
        return { ok: true, message: `Assigned ${bookingId} to room ${roomCode}.`, data };
      } catch (err) {
        return this.handlePostFailure('assign', `Assign ${bookingId} -> ${roomCode}`, err, async () => {
          await this.reconcileState(true);
          const refreshed = this.state.bookings.get(bookingId);
          return refreshed?.assignedRoom === roomCode;
        });
      } finally {
        this.state.pendingAssignBookingIds.delete(bookingId);
        this.state.pendingAssignRooms.delete(roomCode);
      }
    });
  }

  async performClean(
    roomCode: string,
    reason: string,
    source: 'rule' | 'gemini_validated' | 'gemini_fallback' | 'manual',
    forceClean: boolean,
  ): Promise<ManualActionResult> {
    if (this.state.runDayFinished) {
      return { ok: false, message: 'Operating day has finished; writes are halted.' };
    }
    return this.withRoomMutationLock(async () => {
      if (this.state.runDayFinished) {
        return { ok: false, message: 'Operating day has finished; writes are halted.' };
      }

      if (this.lastRoomsSyncWallMs > 0) {
        await this.ensureFreshRooms(1_200);
      }

      const room = this.state.rooms.get(roomCode);
      const validation = validateCleanAction({
        room,
        activeCleanersCount: this.state.getActiveCleanersCount(),
        pendingCleanRooms: this.state.pendingCleanRooms,
        pendingAssignRooms: this.state.pendingAssignRooms,
        forceClean,
      });

      if (!validation.valid) {
        if (validation.reason.includes('already active')) {
          this.state.counters.duplicateActionsPrevented += 1;
        } else {
          this.state.counters.validationRejections += 1;
        }
        this.logger.log({
          hotelTime: this.state.hotelTime,
          category: 'validation',
          action: `Rejected clean Room ${roomCode}`,
          source,
          status: 'rejected',
          reason: validation.reason,
        });
        return { ok: false, message: validation.reason };
      }

      this.state.pendingCleanRooms.add(roomCode);
      try {
        const { data, latencyMs } = await this.api.cleanRoom(roomCode);
        this.state.recordCleanStarted(roomCode, reason);
        this.logger.log({
          hotelTime: this.state.hotelTime,
          category: 'clean',
          action: `Dispatched cleaner -> Room ${roomCode}`,
          source,
          status: 'success',
          reason,
          payloadSummary: `room=${roomCode}`,
          latencyMs,
          endpoint: 'POST /clean',
        });
        this.emit();
        return { ok: true, message: `Cleaner dispatched to room ${roomCode} (30m job).`, data };
      } catch (err) {
        return this.handlePostFailure('clean', `Clean Room ${roomCode}`, err, async () => {
          await this.reconcileState(true);
          const rm = this.state.rooms.get(roomCode);
          return Boolean(rm?.cleaning || rm?.cleanerInside);
        });
      } finally {
        this.state.pendingCleanRooms.delete(roomCode);
      }
    });
  }

  async performRepair(
    roomCode: string,
    reason: string,
    source: 'rule' | 'gemini_validated' | 'gemini_fallback' | 'manual',
    ticketId?: string,
    forceRepair = false,
  ): Promise<ManualActionResult> {
    if (this.state.runDayFinished) {
      return { ok: false, message: 'Operating day has finished; writes are halted.' };
    }
    return this.withRoomMutationLock(async () => {
      if (this.state.runDayFinished) {
        return { ok: false, message: 'Operating day has finished; writes are halted.' };
      }

      if (this.lastRoomsSyncWallMs > 0) {
        await this.ensureFreshRooms(1_500);
      }

      const room = this.state.rooms.get(roomCode);
      const validation = validateRepairAction({
        room,
        activeRepairCount: this.state.getActiveRepairCount(),
        pendingRepairRooms: this.state.pendingRepairRooms,
        forceRepair,
      });

      if (!validation.valid) {
        if (validation.reason.includes('already active')) {
          this.state.counters.duplicateActionsPrevented += 1;
        } else {
          this.state.counters.validationRejections += 1;
        }
        this.logger.log({
          hotelTime: this.state.hotelTime,
          category: 'validation',
          action: `Rejected repair Room ${roomCode}`,
          source,
          status: 'rejected',
          reason: validation.reason,
        });
        return { ok: false, message: validation.reason };
      }

      this.state.pendingRepairRooms.add(roomCode);
      try {
        const { data, latencyMs } = await this.api.repairRoom(roomCode);
        this.state.recordRepairStarted(roomCode, ticketId);
        this.logger.log({
          hotelTime: this.state.hotelTime,
          category: 'repair',
          action: `Dispatched maintenance -> Room ${roomCode}`,
          source,
          status: 'success',
          reason,
          payloadSummary: `room=${roomCode}`,
          latencyMs,
          endpoint: 'POST /repair',
        });
        this.emit();
        return { ok: true, message: `Repair person dispatched to room ${roomCode} (45m job).`, data };
      } catch (err) {
        return this.handlePostFailure('repair', `Repair Room ${roomCode}`, err, async () => {
          await this.reconcileState(true);
          return Boolean(this.state.rooms.get(roomCode)?.repairing);
        });
      } finally {
        this.state.pendingRepairRooms.delete(roomCode);
      }
    });
  }

  async performReply(
    messageId: string,
    text: string,
    topics: string[],
    escalate: boolean,
    source: 'rule' | 'gemini_validated' | 'gemini_fallback' | 'manual',
    reason: string,
  ): Promise<ManualActionResult> {
    if (this.state.runDayFinished) {
      return { ok: false, message: 'Operating day has finished; writes are halted.' };
    }
    if (this.uncertainReplyMessageIds.has(messageId)) {
      this.state.counters.duplicateActionsPrevented += 1;
      return {
        ok: false,
        message: `Reply to ${messageId} had an uncertain outcome earlier; automatic retry blocked to obey reply-once.`,
      };
    }
    if (this.state.pendingReplyMessageIds.has(messageId)) {
      this.state.counters.duplicateActionsPrevented += 1;
      return { ok: false, message: `Reply already in flight for message ${messageId}.` };
    }

    const message = this.state.messages.get(messageId);
    const validation = validateReplyAction({
      message,
      text,
      topics,
      escalate,
    });

    if (!validation.valid) {
      if (validation.reason.includes('already been answered')) {
        this.state.counters.duplicateActionsPrevented += 1;
      } else {
        this.state.counters.validationRejections += 1;
      }
      this.logger.log({
        hotelTime: this.state.hotelTime,
        category: 'validation',
        action: `Rejected reply to ${messageId}`,
        source,
        status: 'rejected',
        reason: validation.reason,
      });
      return { ok: false, message: validation.reason };
    }

    const finalTopics = validation.sanitizedTopics as MessageTopic[];
    const finalEscalate = Boolean(validation.enforcedEscalate);

    this.state.pendingReplyMessageIds.add(messageId);
    try {
      const { data, latencyMs } = await this.api.replyMessage({
        message_id: messageId,
        text: text.trim(),
        topics: finalTopics,
        escalate: finalEscalate,
      });
      this.replyRetryCounts.delete(messageId);
      this.uncertainReplyMessageIds.delete(messageId);
      this.state.recordReplySent(messageId, text.trim(), finalTopics, finalEscalate, source);
      this.logger.log({
        hotelTime: this.state.hotelTime,
        category: 'reply',
        action: `Replied to ${messageId} (${finalTopics.join(', ')}${finalEscalate ? ' · ESCALATED' : ''})`,
        source,
        status: 'success',
        reason,
        payloadSummary: `topics=[${finalTopics.join(',')}], escalate=${finalEscalate}`,
        latencyMs,
        endpoint: 'POST /reply',
      });
      this.emit();
      return {
        ok: true,
        message: `Reply sent to message ${messageId}${finalEscalate ? ' (escalated)' : ''}.`,
        data,
      };
    } catch (err) {
      return this.handlePostFailure(
        'reply',
        `Reply to ${messageId}`,
        err,
        async () => {
          await this.reconcileState(true);
          return Boolean(this.state.messages.get(messageId)?.replied);
        },
        messageId,
      );
    } finally {
      this.state.pendingReplyMessageIds.delete(messageId);
    }
  }

  /**
   * Reconciles hotel state if a POST request timed out or returned an uncertain response (5xx/network error)
   * before treating it as failed. For POST /reply, blocks blind retries permanently for that message ID.
   */
  private async handlePostFailure(
    category: 'assign' | 'clean' | 'repair' | 'reply',
    actionLabel: string,
    err: unknown,
    verifyApplied: () => Promise<boolean>,
    uncertainReplyMessageId?: string,
  ): Promise<ManualActionResult> {
    const cleanMsg = sanitizeErrorMessage(err, [this.config.hotelApiKey]);

    // Reconcile server-enforced reply-once HTTP 409 ("This message already has a reply.") cleanly
    if (
      category === 'reply' &&
      uncertainReplyMessageId &&
      err instanceof HotelApiError &&
      err.statusCode === 409 &&
      /already has a reply|already replied/i.test(err.bodyText ?? cleanMsg)
    ) {
      this.state.recordMessageAlreadyReplied(uncertainReplyMessageId);
      this.replyRetryCounts.delete(uncertainReplyMessageId);
      this.uncertainReplyMessageIds.delete(uncertainReplyMessageId);
      this.logger.log({
        hotelTime: this.state.hotelTime,
        category: 'reconcile',
        action: `Confirmed already replied: ${actionLabel}`,
        source: 'system',
        status: 'success',
        reason: 'API returned HTTP 409 confirming this message already has a reply; marked replied locally to avoid duplicate attempts.',
      });
      this.emit();
      return { ok: true, message: `${actionLabel} already answered on server; reconciled locally.` };
    }

    const isUncertain = err instanceof HotelApiError && (err.isTimeout || err.isUncertain);

    if (isUncertain) {
      this.logger.log({
        hotelTime: this.state.hotelTime,
        category: 'reconcile',
        action: `Reconciling after uncertain POST: ${actionLabel}`,
        source: 'system',
        status: 'warning',
        reason: 'POST request outcome was uncertain (timeout, network error, or 5xx); verifying live hotel state before retrying to prevent duplicate action.',
      });
      try {
        const applied = await verifyApplied();
        if (applied) {
          if (category === 'reply' && uncertainReplyMessageId) {
            this.replyRetryCounts.delete(uncertainReplyMessageId);
            this.uncertainReplyMessageIds.delete(uncertainReplyMessageId);
          }
          this.logger.log({
            hotelTime: this.state.hotelTime,
            category: 'reconcile',
            action: `Confirmed applied: ${actionLabel}`,
            source: 'system',
            status: 'success',
            reason: 'Live state reconciliation confirmed the uncertain POST succeeded on the server.',
          });
          this.emit();
          return { ok: true, message: `${actionLabel} confirmed applied after state reconciliation.` };
        }
      } catch {
        // Fall through to report error
      }

      if (category === 'reply' && uncertainReplyMessageId) {
        const isExplicitTransient503 =
          err instanceof HotelApiError && !err.isTimeout && err.statusCode === 503;
        if (isExplicitTransient503) {
          const attempts = (this.replyRetryCounts.get(uncertainReplyMessageId) ?? 0) + 1;
          this.replyRetryCounts.set(uncertainReplyMessageId, attempts);
          if (attempts < 3) {
            const msg = `Transient HTTP 503 on POST /reply for ${uncertainReplyMessageId} (attempt ${attempts}/3); will retry on next cycle (${cleanMsg}).`;
            this.logger.log({
              hotelTime: this.state.hotelTime,
              category: 'reconcile',
              action: `Scheduled reply retry (${attempts}/3): ${actionLabel}`,
              source: 'system',
              status: 'warning',
              reason: msg,
            });
            this.emit();
            return { ok: false, message: msg };
          }
        }
        this.uncertainReplyMessageIds.add(uncertainReplyMessageId);
        const msg = `Uncertain POST /reply for ${uncertainReplyMessageId}: blind retry halted to obey reply-once rule (${cleanMsg}).`;
        this.logger.log({
          hotelTime: this.state.hotelTime,
          category: 'reconcile',
          action: `Blocked retry: ${actionLabel}`,
          source: 'system',
          status: 'warning',
          reason: msg,
        });
        this.emit();
        return { ok: false, message: msg };
      }
    }

    this.logger.log({
      hotelTime: this.state.hotelTime,
      category: 'api_error',
      action: `${actionLabel} failed`,
      source: 'system',
      status: 'error',
      reason: cleanMsg,
    });
    this.emit();
    return { ok: false, message: cleanMsg };
  }

  toggleRoomBlock(roomCode: string, blocked: boolean, reason?: string): ManualActionResult {
    if (!this.state.rooms.has(roomCode)) {
      return { ok: false, message: `Room ${roomCode} does not exist.` };
    }
    if (blocked) {
      this.state.blockRoomForIncident(roomCode, reason?.trim() || 'Blocked manually by operator');
    } else {
      this.state.unblockRoom(roomCode);
    }
    this.logger.log({
      hotelTime: this.state.hotelTime,
      category: 'incident',
      action: blocked ? `Manually blocked room ${roomCode}` : `Unblocked room ${roomCode}`,
      source: 'manual',
      status: 'info',
      reason: reason?.trim() || (blocked ? 'Prevented from automatic room allocation.' : 'Returned room to allocation pool.'),
    });
    this.emit();
    return { ok: true, message: blocked ? `Room ${roomCode} blocked.` : `Room ${roomCode} unblocked.` };
  }

  resolveIncident(noticeId: string): ManualActionResult {
    const incident = this.state.incidents.get(noticeId);
    if (!incident) return { ok: false, message: `Incident ${noticeId} not found.` };
    incident.status = 'resolved';
    incident.requiresManualIntervention = false;
    this.state.releaseNoticeReservations(noticeId);
    this.logger.log({
      hotelTime: this.state.hotelTime,
      category: 'incident',
      action: `Marked incident ${noticeId} resolved`,
      source: 'manual',
      status: 'success',
      reason: 'Operator confirmed incident mitigation complete and released room reservations.',
    });
    this.emit();
    return { ok: true, message: `Incident ${noticeId} marked resolved.` };
  }

  buildPriorityQueue(): PriorityTask[] {
    const tasks: PriorityTask[] = [];
    const hotelTime = this.state.hotelTime;
    const noticeDeadlines = this.getNoticeDeadlinesByRoom();

    // 1. Safety messages
    for (const m of this.state.messages.values()) {
      if (m.replied || !m.isSafety) continue;
      const rem = diffHotelMinutes(hotelTime, m.deadline) ?? 30;
      tasks.push({
        taskId: `reply-${m.messageId}`,
        kind: 'reply_safety',
        priorityScore: 1000 + Math.max(0, 60 - rem) * 10,
        title: `Safety reply: ${m.guestName ?? m.room ?? m.messageId}`,
        reason: `30m safety SLA · escalate=true · ${m.text.slice(0, 70)}`,
        deadline: m.deadline,
        remainingMinutes: rem,
        taskDurationMinutes: 0,
        deadlineSlackMinutes: rem,
        targetId: m.messageId,
        room: m.room,
        messageId: m.messageId,
        safetyCritical: true,
      });
    }

    // 2. Active incidents needing action or hold monitoring
    for (const n of this.state.incidents.values()) {
      if (n.status === 'resolved') continue;
      const rem = n.deadline ? diffHotelMinutes(hotelTime, n.deadline) ?? undefined : undefined;
      const holdPending = n.status === 'verified_hold';
      tasks.push({
        taskId: `incident-${n.noticeId}`,
        kind: 'incident',
        priorityScore: holdPending ? 620 : n.severity === 'critical' ? 950 : 750,
        title: holdPending
          ? `Incident notice (${n.severity} · verified hold)`
          : `Incident notice (${n.severity})`,
        reason: n.manualAlertReason || n.summary,
        deadline: n.holdUntil ?? n.deadline,
        remainingMinutes: rem,
        taskDurationMinutes: 0,
        deadlineSlackMinutes: rem,
        targetId: n.noticeId,
        safetyCritical: n.severity === 'critical' && !holdPending,
      });
    }

    // 3. Waiting arrived guests
    for (const b of this.state.getWaitingQueue()) {
      const rem = b.waitDeadline ? diffHotelMinutes(hotelTime, b.waitDeadline) ?? 30 : 30;
      const eff = b.effectiveMinRoomType ?? b.requestedRoomType;
      const sf = b.stepFree || b.preferences.mandatory.stepFree;
      tasks.push({
        taskId: `assign-${b.bookingId}`,
        kind: 'assign_guest',
        priorityScore: 800 + Math.max(0, 40 - rem) * 8 + (sf ? 25 : 0),
        title: `Assign ${b.guestName} (${eff}${sf ? ', step_free' : ''})`,
        reason: `30m waiting SLA · ${b.roomTypeKnown ? b.preferences.summary : 'Awaiting booking room_type refresh'}`,
        deadline: b.waitDeadline,
        remainingMinutes: rem,
        taskDurationMinutes: 0,
        deadlineSlackMinutes: rem,
        targetId: b.bookingId,
        bookingId: b.bookingId,
        safetyCritical: false,
      });
    }

    // 4. Maintenance queue
    const repairs = prioritizeRepairJobs({
      tickets: Array.from(this.state.maintenanceTickets.values()),
      rooms: Array.from(this.state.rooms.values()),
      hotelTime,
      activeRepairCount: 0,
      pendingRepairRooms: this.state.pendingRepairRooms,
      noticeDeadlinesByRoom: noticeDeadlines,
    });
    for (const r of repairs) {
      tasks.push({
        taskId: `repair-${r.ticketId}`,
        kind: 'repair',
        priorityScore: (r.severity === 'safety' ? 880 : 520) + Math.min(200, r.score * 0.5),
        title: `Repair Room ${r.room}${r.severity === 'safety' ? ' (safety)' : ''}`,
        reason: r.reason,
        deadline: r.deadline,
        remainingMinutes: r.remainingMinutes ?? undefined,
        taskDurationMinutes: HOTEL_CONSTANTS.REPAIR_DURATION_MIN,
        deadlineSlackMinutes: r.slackMinutes ?? undefined,
        targetId: r.ticketId,
        room: r.room,
        safetyCritical: r.severity === 'safety',
      });
    }

    // 5. Housekeeping queue
    const cleans = prioritizeCleaningJobs({
      rooms: Array.from(this.state.rooms.values()),
      waitingQueue: this.state.getWaitingQueue(),
      upcomingArrivals: this.state.getUpcomingArrivals(),
      hotelTime,
      activeCleanersCount: 0,
      pendingCleanRooms: this.state.pendingCleanRooms,
      noticeDeadlinesByRoom: noticeDeadlines,
    });
    for (const c of cleans.slice(0, 6)) {
      tasks.push({
        taskId: `clean-${c.room}`,
        kind: 'clean',
        priorityScore: 420 + Math.min(300, c.score),
        title: `Clean Room ${c.room}`,
        reason: c.reason,
        deadline: c.deadline,
        remainingMinutes: c.remainingMinutes ?? undefined,
        taskDurationMinutes: HOTEL_CONSTANTS.CLEAN_DURATION_MIN,
        deadlineSlackMinutes: c.slackMinutes ?? undefined,
        targetId: c.room,
        room: c.room,
        safetyCritical: false,
      });
    }

    // 6. Normal guest replies
    for (const m of this.state.messages.values()) {
      if (m.replied || m.isSafety || this.uncertainReplyMessageIds.has(m.messageId)) continue;
      const rem = diffHotelMinutes(hotelTime, m.deadline) ?? 120;
      tasks.push({
        taskId: `reply-${m.messageId}`,
        kind: 'reply_normal',
        priorityScore: (m.isRefund ? 620 : 380) + Math.max(0, 120 - rem) * 2,
        title: `Reply: ${m.guestName ?? m.room ?? m.messageId} (${m.topics.join(', ')})`,
        reason: `2h SLA${m.escalate ? ' · escalate=true' : ''} · ${m.text.slice(0, 70)}`,
        deadline: m.deadline,
        remainingMinutes: rem,
        taskDurationMinutes: 0,
        deadlineSlackMinutes: rem,
        targetId: m.messageId,
        room: m.room,
        messageId: m.messageId,
        safetyCritical: false,
      });
    }

    // Sort: safety-critical first, then tighter/negative deadline slack, then priority score
    tasks.sort((a, b) => {
      if (a.safetyCritical !== b.safetyCritical) return a.safetyCritical ? -1 : 1;
      const aUrgentSlack = a.deadlineSlackMinutes !== undefined && a.deadlineSlackMinutes <= 30;
      const bUrgentSlack = b.deadlineSlackMinutes !== undefined && b.deadlineSlackMinutes <= 30;
      if (aUrgentSlack !== bUrgentSlack) return aUrgentSlack ? -1 : 1;
      if (aUrgentSlack && bUrgentSlack) {
        return (a.deadlineSlackMinutes ?? 999) - (b.deadlineSlackMinutes ?? 999);
      }
      return b.priorityScore - a.priorityScore;
    });
    return tasks;
  }

  private buildAlerts(priorityQueue: PriorityTask[]): AlertItem[] {
    const alerts: AlertItem[] = [];
    const apiHealth = this.api.getHealthStats();

    if (!apiHealth.configured) {
      alerts.push({
        alertId: 'cfg-hotel-key',
        severity: 'warning',
        category: 'config',
        title: 'Authentication Failed — HOTEL_API_KEY missing',
        detail: 'Add your Azzurro Hotels API key to the server environment (Secrets or .env) to connect to the live hotel.',
      });
    } else if (apiHealth.connectionState === 'day_finished') {
      alerts.push({
        alertId: 'api-day-finished',
        severity: 'warning',
        category: 'api',
        title: `Connected · Previous Hotel Day Finished${apiHealth.lastStatusCode ? ` (HTTP ${apiHealth.lastStatusCode})` : ''}`,
        detail:
          apiHealth.lastError ||
          'API authentication succeeded, but the previous hotel day is over. Start a new practice or final run on your interview page, then click Sync Now.',
      });
    } else if (apiHealth.connectionState === 'no_active_day') {
      alerts.push({
        alertId: 'api-no-day',
        severity: 'warning',
        category: 'api',
        title: 'Connected · No Active Hotel Day (HTTP 409)',
        detail:
          apiHealth.lastError ||
          'API connection and Bearer authentication succeeded, but no hotel day is running yet. Start a run on your interview page, then click Sync Now.',
      });
    } else if (apiHealth.connectionState === 'auth_failed') {
      alerts.push({
        alertId: 'api-auth-failed',
        severity: 'critical',
        category: 'api',
        title: `Authentication Failed${apiHealth.lastStatusCode ? ` (HTTP ${apiHealth.lastStatusCode})` : ''}`,
        detail: apiHealth.lastError || 'Check that HOTEL_API_KEY matches your Azzurro Hotels assessment key.',
      });
    } else if (apiHealth.connectionState === 'rate_limited') {
      alerts.push({
        alertId: 'api-rate-limited',
        severity: 'warning',
        category: 'api',
        title: 'Rate Limited (HTTP 429)',
        detail: apiHealth.lastError || 'Outbound requests are temporarily rate limited. StayPilot caps requests at 4 req/s.',
      });
    } else if (apiHealth.connectionState === 'backend_unavailable') {
      alerts.push({
        alertId: 'api-backend-unavailable',
        severity: 'critical',
        category: 'api',
        title: `Backend Unavailable${apiHealth.lastStatusCode ? ` (HTTP ${apiHealth.lastStatusCode})` : ''}`,
        detail: apiHealth.lastError || 'The Azzurro Hotels API returned a server error (5xx).',
      });
    } else if (apiHealth.connectionState === 'network_error') {
      alerts.push({
        alertId: 'api-network-error',
        severity: 'critical',
        category: 'api',
        title: 'Network Error Reaching Hotel API',
        detail: apiHealth.lastError || 'Could not reach the Azzurro Hotels API due to a network error or timeout.',
      });
    } else if (apiHealth.lastError && !apiHealth.connected) {
      alerts.push({
        alertId: 'api-disconnected',
        severity: 'critical',
        category: 'api',
        title: 'Disconnected from Hotel API',
        detail: apiHealth.lastError,
      });
    }

    for (const n of this.state.incidents.values()) {
      if (n.status === 'resolved') continue;
      const isVerifiedHold = n.status === 'verified_hold';
      alerts.push({
        alertId: `inc-${n.noticeId}`,
        severity: isVerifiedHold ? 'info' : n.severity === 'critical' ? 'critical' : 'warning',
        category: 'incident',
        title: isVerifiedHold
          ? `Notice verified — holding until ${n.holdUntil ?? n.deadline ?? 'release'}`
          : n.requiresManualIntervention
            ? 'Incident requires operator review'
            : 'Active operational notice',
        detail: isVerifiedHold
          ? `All required room conditions verified against live /rooms state. ${n.summary}`
          : n.manualAlertReason || n.summary,
        hotelTime: n.receivedAt,
        targetId: n.noticeId,
      });
    }

    for (const b of this.state.bookings.values()) {
      if (
        (b.status === 'arrived' || b.status === 'confirmed' || b.status === 'expected') &&
        !b.assignedRoom &&
        b.preferences.needsReview
      ) {
        alerts.push({
          alertId: `rev-${b.bookingId}`,
          severity: 'warning',
          category: 'deadline',
          title: `Booking comment needs review: ${b.guestName} (${b.bookingId})`,
          detail: b.comment,
          targetId: b.bookingId,
        });
      }
    }

    for (const task of priorityQueue) {
      if (task.safetyCritical && task.kind === 'reply_safety') {
        alerts.push({
          alertId: `safe-${task.targetId}`,
          severity: 'critical',
          category: 'safety',
          title: task.title,
          detail: `Due ${task.deadline ?? 'soon'} (${formatDurationCompact(task.remainingMinutes)} left). ${task.reason}`,
          hotelTime: task.deadline,
          targetRoom: task.room,
          targetId: task.targetId,
        });
      } else if (task.remainingMinutes !== undefined && task.remainingMinutes <= 20 && task.kind !== 'incident') {
        alerts.push({
          alertId: `sla-${task.taskId}`,
          severity: task.remainingMinutes <= 5 ? 'critical' : 'warning',
          category: 'deadline',
          title: `Approaching deadline: ${task.title}`,
          detail: `${formatDurationCompact(task.remainingMinutes)} remaining (due ${task.deadline}).`,
          hotelTime: task.deadline,
          targetRoom: task.room,
          targetId: task.targetId,
        });
      }
    }

    return alerts;
  }

  getSnapshot(): HotelSnapshot {
    const rooms = Array.from(this.state.rooms.values()).sort((a, b) => a.room.localeCompare(b.room));
    const bookings = Array.from(this.state.bookings.values());
    const waitingQueue = this.state.getWaitingQueue();
    const upcomingArrivals = this.state.getUpcomingArrivals();
    const messages = Array.from(this.state.messages.values()).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
    const maintenanceTickets = Array.from(this.state.maintenanceTickets.values());
    const allCleanJobs = Array.from(this.state.cleaningJobs.values());
    const activeCleaningJobs = allCleanJobs.filter((j) => j.status === 'in_progress');
    const completedCleaningJobs = allCleanJobs.filter((j) => j.status === 'completed').reverse();
    const activeRepairJob = maintenanceTickets.find((t) => t.status === 'in_progress');
    const incidents = Array.from(this.state.incidents.values()).reverse();
    const priorityQueue = this.buildPriorityQueue();
    const alerts = this.buildAlerts(priorityQueue);
    const syncStats = this.eventSync.getStats();

    return {
      engineMode: this.engineMode,
      rulesOnly: this.rulesOnly,
      hotelTime: this.state.hotelTime,
      runStatus: this.state.runStatus,
      runDayFinished: this.state.runDayFinished,
      eventCursor: syncStats.cursor,
      lastEventPollAt: this.lastEventPollAt,
      lastReportSyncAt: this.lastReportSyncAt,
      eventsProcessed: syncStats.eventsProcessed,
      duplicatesSkipped: syncStats.duplicatesSkipped,
      rooms,
      bookings,
      waitingQueue,
      upcomingArrivals,
      messages,
      maintenanceTickets,
      activeCleaningJobs,
      completedCleaningJobs,
      activeRepairJob,
      incidents,
      priorityQueue,
      nextCriticalAction: priorityQueue[0],
      recommendedAllocations: this.lastRecommendedAllocations,
      alerts,
      recentLogs: this.logger.getRecent(160),
      apiHealth: this.api.getHealthStats(),
      summary: this.state.buildSummary(),
    };
  }
}
