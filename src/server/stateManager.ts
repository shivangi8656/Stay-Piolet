import {
  HOTEL_CONSTANTS,
  deriveRoomMeta,
  maxRoomType,
  tryNormalizeRoomType,
  type BookingInfo,
  type BookingStatus,
  type CleaningJob,
  type GuestMessage,
  type IncidentNotice,
  type MaintenanceTicket,
  type OperationalSummary,
  type RawHotelEvent,
  type RoomInfo,
  type RoomStatus,
  type RoomType,
} from '../shared/types.ts';
import { addHotelMinutes, diffHotelMinutes, parseHotelTimeToMinutes } from '../shared/time.ts';
import { parsePreferencesDeterministic } from './preferenceParser.ts';
import { classifyMessageDeterministic } from './communicationProcessor.ts';

function pickStr(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return undefined;
}

const BOOKING_TYPE_FIELDS = [
  'room_type', 'roomType', 'requested_room_type', 'booked_room_type', 'room_size', 'size', 'category', 'type',
];

function readBookingRoomType(row: Record<string, unknown>): RoomType | undefined {
  for (const field of BOOKING_TYPE_FIELDS) {
    const value = row[field];
    const roomType = tryNormalizeRoomType(value && typeof value === 'object'
      ? pickStr(value as Record<string, unknown>, ['name', 'type', 'code'])
      : value);
    if (roomType) return roomType;
  }
  return undefined;
}

function bookingReportRows(raw: unknown, depth = 0): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== 'object' || depth >= 3) return [];
  const report = raw as Record<string, unknown>;
  for (const key of ['bookings', 'data', 'report', 'booking_report', 'items', 'rows', 'results']) {
    if (Array.isArray(report[key])) return report[key];
    const nested = bookingReportRows(report[key], depth + 1);
    if (nested.length > 0) return nested;
  }
  return [];
}

function pickBool(obj: Record<string, unknown>, keys: string[]): boolean | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0;
    if (typeof v === 'string') {
      const s = v.toLowerCase().trim();
      if (s === 'true' || s === 'yes' || s === '1') return true;
      if (s === 'false' || s === 'no' || s === '0') return false;
    }
  }
  return undefined;
}

function pickNum(obj: Record<string, unknown>, keys: string[]): number | undefined {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '') {
      const parsed = Number.parseFloat(v);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function extractHotelTime(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const direct = pickStr(obj, ['hotel_time', 'hotelTime', 'current_time', 'time', 'clock']);
  if (direct) return direct;
  for (const nestedKey of ['data', 'meta', 'clock', 'hotel', 'status']) {
    const nested = obj[nestedKey];
    if (nested && typeof nested === 'object') {
      const found = pickStr(nested as Record<string, unknown>, [
        'hotel_time',
        'hotelTime',
        'current_time',
        'time',
        'clock',
      ]);
      if (found) return found;
    }
  }
  return undefined;
}

function buildCanonical20Rooms(): Map<string, RoomInfo> {
  const map = new Map<string, RoomInfo>();
  for (let floor = 1; floor <= HOTEL_CONSTANTS.TOTAL_FLOORS; floor += 1) {
    for (let unit = 1; unit <= HOTEL_CONSTANTS.ROOMS_PER_FLOOR; unit += 1) {
      const code = `${floor}0${unit}`;
      const meta = deriveRoomMeta(code);
      map.set(code, {
        room: code,
        floor: meta.floor,
        unit: meta.unit,
        roomType: meta.roomType,
        status: 'unknown',
        occupied: false,
        dirty: false,
        cleaning: false,
        cleanerInside: false,
        repairing: false,
        needsRepair: false,
        stepFree: meta.stepFree,
        blocked: false,
        hasLiveData: false,
      });
    }
  }
  return map;
}

function normalizeBookingStatus(raw: string | undefined): BookingStatus {
  const s = (raw ?? '').toLowerCase().trim();
  if (s.includes('cancel')) return 'cancelled';
  if (s.includes('check') && s.includes('out')) return 'checked_out';
  if (s === 'departed' || s === 'completed') return 'checked_out';
  if (s.includes('check') && s.includes('in')) return 'checked_in';
  if (s === 'in_house' || s === 'occupied' || s === 'staying' || s === 'seated') return 'checked_in';
  if (s.includes('arriv') || s === 'waiting') return 'arrived';
  if (s.includes('no_show') || s.includes('noshow')) return 'no_show';
  if (s.includes('left') || s.includes('walk')) return 'left';
  if (s.includes('confirm')) return 'confirmed';
  if (s.includes('expect') || s === 'pending' || s === 'upcoming' || s === 'booked') return 'expected';
  return 'confirmed';
}

function deriveRoomStatus(room: RoomInfo): RoomStatus {
  if (room.blocked) return 'blocked';
  if (room.repairing) return 'maintenance';
  if (room.cleaning) return 'cleaning';
  if (room.occupied) return 'occupied';
  if (room.dirty) return 'dirty';
  return 'clean';
}

/**
 * Maintains locally synchronized hotel state using event-sourced updates
 * reconciled against periodic /status, /rooms, and hourly /bookings snapshots.
 */
export class HotelStateManager {
  hotelTime = '--:--';
  dayStartedAt?: string;
  runStatus = 'idle';
  runDayFinished = false;

  rooms = new Map<string, RoomInfo>();
  bookings = new Map<string, BookingInfo>();
  messages = new Map<string, GuestMessage>();
  maintenanceTickets = new Map<string, MaintenanceTicket>();
  cleaningJobs = new Map<string, CleaningJob>();
  incidents = new Map<string, IncidentNotice>();

  // Track which bookings received event updates after the last hourly report timestamp
  private readonly bookingEventVersions = new Map<string, number>();
  private eventSeq = 0;
  private cleanJobSeq = 0;
  private ticketSeq = 0;
  private noticeSeq = 0;

  // Accurate operational counters (no fabricated scores)
  counters = {
    guestsAssigned: 0,
    guestsAssignedOnTime: 0,
    guestsMissedDeadline: 0,
    upgradesGiven: 0,
    stepFreeAssignedFloor1: 0,
    cleanJobsStarted: 0,
    cleanJobsCompleted: 0,
    cleanJobsOnTime: 0,
    cleanJobsOverdue: 0,
    messagesReplied: 0,
    messagesRepliedOnTime: 0,
    safetyRepliedOnTime: 0,
    refundEscalations: 0,
    otherEscalations: 0,
    repairsDispatched: 0,
    repairsCompleted: 0,
    repairsOnTime: 0,
    duplicateActionsPrevented: 0,
    validationRejections: 0,
  };

  // Rooms locked locally due to active incident notices (blocked = do not assign, reserved = hold for notice target)
  private readonly incidentBlockedRooms = new Map<string, string>();
  private readonly incidentBlockedFloors = new Map<number, string>();
  private readonly noticeReservations = new Map<string, { noticeId: string; until?: string; reason: string }>();

  // In-flight POST guards preventing duplicate concurrent dispatches
  readonly pendingCleanRooms = new Set<string>();
  readonly pendingRepairRooms = new Set<string>();
  readonly pendingReplyMessageIds = new Set<string>();
  readonly pendingAssignBookingIds = new Set<string>();
  readonly pendingAssignRooms = new Set<string>();

  // Track rooms whose event updates should not be wiped by stale /rooms lag
  private readonly localRoomLocks = new Map<string, { type: 'clean' | 'repair'; untilWallMs: number }>();

  constructor() {
    this.rooms = buildCanonical20Rooms();
  }

  reset(): void {
    this.hotelTime = '--:--';
    this.dayStartedAt = undefined;
    this.runStatus = 'idle';
    this.runDayFinished = false;
    this.rooms = buildCanonical20Rooms();
    this.bookings.clear();
    this.messages.clear();
    this.maintenanceTickets.clear();
    this.cleaningJobs.clear();
    this.incidents.clear();
    this.bookingEventVersions.clear();
    this.incidentBlockedRooms.clear();
    this.incidentBlockedFloors.clear();
    this.noticeReservations.clear();
    this.pendingCleanRooms.clear();
    this.pendingRepairRooms.clear();
    this.pendingReplyMessageIds.clear();
    this.pendingAssignBookingIds.clear();
    this.pendingAssignRooms.clear();
    this.localRoomLocks.clear();
    this.eventSeq = 0;
    this.cleanJobSeq = 0;
    this.ticketSeq = 0;
    this.noticeSeq = 0;
    for (const k of Object.keys(this.counters) as Array<keyof typeof this.counters>) {
      this.counters[k] = 0;
    }
  }

  applyStatusResponse(raw: unknown): {
    hotelTime: string;
    finished: boolean;
    active: boolean;
    runStatus: string;
    clockRestarted: boolean;
    newSessionDetected: boolean;
  } {
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const prevMins = parseHotelTimeToMinutes(this.hotelTime);
    const wasFinished = this.runDayFinished;
    const time = extractHotelTime(raw);
    if (time) {
      this.hotelTime = time;
      if (!this.dayStartedAt) this.dayStartedAt = time;
    }

    const reportedStatus = pickStr(obj, ['status', 'state', 'run_status', 'phase']);
    const status = reportedStatus ?? this.runStatus;
    const nextMins = parseHotelTimeToMinutes(this.hotelTime);

    const finishedBool = pickBool(obj, ['finished', 'done', 'ended', 'is_finished', 'day_finished', 'completed']);
    const activeBool = pickBool(obj, ['running', 'active']);

    const explicitlyFinished =
      finishedBool === true ||
      /\b(finish(?:ed)?|ended|complete(?:d)?|closed|over|stopped)\b/i.test(reportedStatus ?? '') ||
      (nextMins !== null && nextMins >= HOTEL_CONSTANTS.OPERATING_END_MINUTES && activeBool === false);

    const clockRestarted = prevMins !== null && nextMins !== null && nextMins + 60 < prevMins;
    const explicitlyInactive = activeBool === false ||
      /\b(idle|standby|waiting|inactive|not_started|scheduled)\b/i.test(reportedStatus ?? '');
    const explicitlyActive = !explicitlyInactive && (
      activeBool === true || finishedBool === false || /\b(running|active|in_progress|open)\b/i.test(status) ||
      (Boolean(time) && nextMins !== null && nextMins < HOTEL_CONSTANTS.OPERATING_END_MINUTES)
    );

    let newSessionDetected = false;
    if (explicitlyFinished) {
      this.runDayFinished = true;
      this.runStatus = status === 'idle' ? 'finished' : status;
    } else if (explicitlyActive || (clockRestarted && !explicitlyFinished)) {
      this.runDayFinished = false;
      this.runStatus = status === 'finished' ? 'running' : status;
      if (clockRestarted || (wasFinished && explicitlyActive)) {
        newSessionDetected = true;
        if (time) this.dayStartedAt = time;
      }
    } else {
      this.runStatus = status;
    }

    return {
      hotelTime: this.hotelTime,
      finished: this.runDayFinished,
      active: !explicitlyFinished && explicitlyActive,
      runStatus: this.runStatus,
      clockRestarted,
      newSessionDetected,
    };
  }

  /** Only /status can establish a new session; queued events and hourly reports may be older. */
  advanceHotelTime(time: string | undefined): void {
    if (!time) return;
    const current = parseHotelTimeToMinutes(this.hotelTime);
    const next = parseHotelTimeToMinutes(time);
    if (next !== null && (current === null || next >= current)) this.hotelTime = time;
  }

  applyRoomsResponse(raw: unknown): void {
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const time = extractHotelTime(raw);
    this.advanceHotelTime(time);
    const list = Array.isArray(raw)
      ? raw
      : Array.isArray(obj.rooms)
        ? obj.rooms
        : Array.isArray(obj.data)
          ? obj.data
          : [];

    const nowWall = Date.now();
    const syncIso = new Date().toISOString();
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      const code = pickStr(r, ['room', 'room_number', 'number', 'code', 'id']);
      if (!code) continue;

      const meta = deriveRoomMeta(code);
      const existing = this.rooms.get(code) ?? {
        room: code,
        floor: meta.floor,
        unit: meta.unit,
        roomType: meta.roomType,
        status: 'unknown' as RoomStatus,
        occupied: false,
        dirty: false,
        cleaning: false,
        cleanerInside: false,
        repairing: false,
        needsRepair: false,
        stepFree: meta.stepFree,
        blocked: false,
      };

      const rawStatus = (pickStr(r, ['status', 'state', 'condition']) ?? '').toLowerCase();

      // Official Azzurro Hotels /rooms schema uses:
      //   occupied_by (string | null), clean (boolean), cleaner_inside (boolean)
      // Support both exact official fields and standard aliases.
      const occupiedBy = pickStr(r, ['occupied_by', 'occupiedBy', 'booking_id', 'bookingId', 'current_booking_id', 'guest_booking_id']);
      const explicitOccupiedBool = pickBool(r, ['occupied', 'is_occupied']);
      const apiOccupied =
        explicitOccupiedBool !== undefined
          ? explicitOccupiedBool || Boolean(occupiedBy)
          : Boolean(occupiedBy) || rawStatus === 'occupied' || rawStatus === 'in_use';

      const explicitCleanerInside = pickBool(r, ['cleaner_inside', 'cleanerInside']);
      const explicitCleaningBool = pickBool(r, ['cleaning', 'is_cleaning', 'being_cleaned']);
      const apiCleaning =
        explicitCleanerInside !== undefined
          ? explicitCleanerInside || Boolean(explicitCleaningBool)
          : explicitCleaningBool ?? (rawStatus === 'cleaning' || rawStatus === 'in_cleaning');

      // clean: boolean (false => dirty, true => clean!). Never assume unknown status is clean.
      const explicitCleanBool = pickBool(r, ['clean', 'is_clean']);
      const explicitDirtyBool = pickBool(r, ['dirty', 'is_dirty', 'needs_cleaning', 'needs_clean']);
      let apiDirty: boolean;
      if (explicitDirtyBool !== undefined) {
        apiDirty = explicitDirtyBool;
      } else if (explicitCleanBool !== undefined) {
        apiDirty = !explicitCleanBool;
      } else if (rawStatus === 'dirty' || rawStatus === 'needs_cleaning') {
        apiDirty = true;
      } else if (rawStatus === 'clean' || rawStatus === 'ready' || rawStatus === 'available') {
        apiDirty = false;
      } else {
        apiDirty = existing.dirty;
      }

      const apiRepairing =
        pickBool(r, ['repairing', 'is_repairing', 'under_repair', 'maintenance', 'in_repair', 'repair_in_progress', 'repairer_inside']) ??
        (rawStatus === 'repairing' || rawStatus === 'maintenance' || rawStatus === 'under_repair');
      const apiNeedsRepair =
        pickBool(r, ['needs_repair', 'broken', 'out_of_order', 'fault', 'damaged']) ??
        Boolean(pickStr(r, ['issue', 'fault', 'damage', 'repair_reason', 'problem']));
      const apiBlocked =
        pickBool(r, ['blocked', 'out_of_service', 'closed', 'unavailable']) ??
        (rawStatus === 'blocked' || rawStatus === 'out_of_service' || rawStatus === 'closed');

      const lock = this.localRoomLocks.get(code);
      const keepCleanLock = lock && lock.type === 'clean' && lock.untilWallMs > nowWall;
      const keepRepairLock = lock && lock.type === 'repair' && lock.untilWallMs > nowWall;

      existing.floor = pickNum(r, ['floor']) ?? meta.floor;
      existing.unit = meta.unit;
      const parsedRoomType = tryNormalizeRoomType(r.type ?? r.room_type ?? r.roomType);
      existing.roomType = parsedRoomType ?? meta.roomType;
      existing.stepFree = pickBool(r, ['step_free', 'stepFree', 'accessible']) ?? existing.floor === 1;
      existing.occupied = apiOccupied;
      existing.occupiedBy = occupiedBy ?? (apiOccupied ? existing.occupiedBy : undefined);
      existing.cleanerInside = Boolean(explicitCleanerInside ?? apiCleaning);
      // Respect authoritative occupied_by / clean: true from API; only keep clean lock while API hasn't flipped clean=true
      existing.cleaning = apiOccupied
        ? false
        : apiCleaning || Boolean(keepCleanLock && explicitCleanBool !== true && explicitCleanerInside !== false && existing.cleaning);
      existing.dirty = apiDirty;
      existing.repairing = apiRepairing || Boolean(keepRepairLock && existing.repairing);
      existing.needsRepair = apiNeedsRepair || existing.needsRepair;
      existing.currentBookingId =
        occupiedBy ??
        (apiOccupied ? existing.currentBookingId : undefined);
      existing.currentGuestName =
        pickStr(r, ['guest_name', 'guestName', 'guest', 'occupant']) ??
        (existing.currentBookingId ? this.bookings.get(existing.currentBookingId)?.guestName : undefined) ??
        (apiOccupied ? existing.currentGuestName : undefined);

      const issue = pickStr(r, ['issue', 'fault', 'damage', 'repair_reason', 'problem']);
      if (issue) existing.issueDescription = issue;

      const reservation = this.noticeReservations.get(code);
      existing.reservedByNoticeId = reservation?.noticeId;
      existing.reservedUntil = reservation?.until;

      const incidentReason = this.incidentBlockedRooms.get(code) ?? this.incidentBlockedFloors.get(existing.floor);
      existing.blocked = apiBlocked || Boolean(incidentReason);
      existing.blockReason =
        incidentReason ??
        reservation?.reason ??
        (apiBlocked ? pickStr(r, ['block_reason', 'reason', 'note']) ?? 'Marked unavailable by hotel API' : undefined);

      const dirtySince = pickStr(r, ['dirty_since', 'checkout_time', 'checked_out_at']);
      if (dirtySince) existing.dirtySince = dirtySince;
      if (existing.dirty && !existing.cleanDeadline) {
        const base = existing.dirtySince ?? this.hotelTime;
        existing.cleanDeadline = addHotelMinutes(base, HOTEL_CONSTANTS.CLEAN_DEADLINE_MIN);
      }
      if (!existing.dirty && !existing.cleaning) {
        existing.dirtySince = undefined;
        existing.cleanDeadline = undefined;
      }

      if (existing.needsRepair && !existing.repairing) {
        this.ensureMaintenanceTicket(code, existing.issueDescription || 'Reported room equipment fault', this.hotelTime, 'normal');
      }

      existing.hasLiveData = true;
      existing.lastSyncedAt = syncIso;
      existing.raw = r;
      existing.status = deriveRoomStatus(existing);
      this.rooms.set(code, existing);

      // Keep live /rooms occupancy synchronized onto the corresponding booking record
      if (existing.occupied && existing.currentBookingId) {
        const linked = this.bookings.get(existing.currentBookingId);
        if (linked && linked.status !== 'cancelled' && linked.status !== 'checked_out') {
          linked.assignedRoom = code;
          linked.status = 'checked_in';
        }
      }
    }
  }

  /**
   * Recomputes booking's effective requirements from booked room_type + explicit step_free + parsed comment.
   */
  recomputeBookingRequirements(booking: BookingInfo): void {
    const parsed = parsePreferencesDeterministic(
      booking.comment,
      booking.stepFree,
      booking.roomTypeKnown ? booking.requestedRoomType : undefined,
    );
    // Preserve Gemini-validated enrichments when comment matches
    const keepAi =
      booking.preferences &&
      booking.preferences.source === 'gemini_validated' &&
      booking.preferences.rawComment === booking.comment;
    if (!keepAi) {
      booking.preferences = parsed;
    } else {
      // Still union mandatory deterministic flags so AI can never weaken rule-detected constraints
      booking.preferences.mandatory.stepFree =
        booking.preferences.mandatory.stepFree || parsed.mandatory.stepFree;
      if (parsed.mandatory.minRoomType) {
        booking.preferences.mandatory.minRoomType = booking.preferences.mandatory.minRoomType
          ? maxRoomType(booking.preferences.mandatory.minRoomType, parsed.mandatory.minRoomType)
          : parsed.mandatory.minRoomType;
      }
      if (parsed.mandatory.requiredFloor && !booking.preferences.mandatory.requiredFloor) {
        booking.preferences.mandatory.requiredFloor = parsed.mandatory.requiredFloor;
      }
      for (const f of parsed.mandatory.excludedFloors) {
        if (!booking.preferences.mandatory.excludedFloors.includes(f)) {
          booking.preferences.mandatory.excludedFloors.push(f);
        }
      }
      for (const rm of parsed.mandatory.excludedRooms) {
        if (!booking.preferences.mandatory.excludedRooms.includes(rm)) {
          booking.preferences.mandatory.excludedRooms.push(rm);
        }
      }
    }
    booking.stepFree = booking.stepFree || booking.preferences.mandatory.stepFree;
    if (booking.stepFree) {
      booking.preferences.mandatory.stepFree = true;
      booking.preferences.mandatory.requiredFloor ??= 1;
    }
    booking.effectiveMinRoomType = maxRoomType(
      booking.requestedRoomType,
      booking.preferences.mandatory.minRoomType,
    );
  }

  /**
   * Reconciles hourly /bookings report WITHOUT overwriting newer event-sourced state,
   * while STILL backfilling missing static/critical fields (guestName, room_type, step_free, comment)
   * if an earlier event omitted them.
   */
  applyBookingsReport(raw: unknown): BookingInfo[] {
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const time = extractHotelTime(raw);
    this.advanceHotelTime(time);
    const list = bookingReportRows(raw);

    const reportUpdated: BookingInfo[] = [];

    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const b = row.booking && typeof row.booking === 'object'
        ? { ...row, ...row.booking as Record<string, unknown> }
        : row;
      const bookingId = pickStr(b, ['booking_id', 'bookingId', 'id', 'code']);
      if (!bookingId) continue;

      const existing = this.bookings.get(bookingId);
      const hasNewerEvent = this.bookingEventVersions.has(bookingId);

      const reportGuestName = pickStr(b, ['guest_name', 'guestName', 'full_name', 'guest', 'name']);
      const parsedRoomType = readBookingRoomType(b);
      const reportStepFree = pickBool(b, ['step_free', 'stepFree', 'accessible', 'needs_step_free']);
      const reportComment = pickStr(b, ['comment', 'comments', 'note', 'notes', 'special_request', 'special_requests', 'requests']);
      const arrivalTime = pickStr(b, ['arrival_time', 'arrivalTime', 'check_in_time', 'checkin_time', 'eta']) ?? existing?.arrivalTime;
      const checkoutTime = pickStr(b, ['checkout_due', 'checkout_time', 'checkoutTime', 'check_out_time']) ?? existing?.checkoutTime;
      const reportedRoom = pickStr(b, ['room', 'room_number', 'assigned_room', 'assignedRoom']);
      const liveRoom = Array.from(this.rooms.values()).find((r) =>
        r.hasLiveData && r.occupied && (r.occupiedBy === bookingId || r.currentBookingId === bookingId),
      );
      const reportedRoomState = reportedRoom ? this.rooms.get(reportedRoom) : undefined;
      // The hourly booking report is not allowed to reserve or occupy a physically
      // vacant room; only a live occupant or an as-yet unverified room can support it.
      const assignedRoom = liveRoom?.room ?? (reportedRoomState?.hasLiveData ? undefined : reportedRoom);
      const rawStatus = pickStr(b, ['status', 'state']);
      const reportStatus = normalizeBookingStatus(rawStatus);
      const guests = pickNum(b, ['guests', 'party_size', 'adults', 'num_guests']) ?? existing?.guests;

      if (existing && hasNewerEvent) {
        let backfilled = false;
        if ((!existing.guestName || existing.guestName === `Guest ${bookingId}`) && reportGuestName) {
          existing.guestName = reportGuestName;
          backfilled = true;
        }
        if (!existing.roomTypeKnown && parsedRoomType) {
          existing.roomType = parsedRoomType;
          existing.requestedRoomType = parsedRoomType;
          existing.roomTypeKnown = true;
          backfilled = true;
        }
        if (reportStepFree && !existing.stepFree &&
          pickBool(existing.raw ?? {}, ['step_free', 'stepFree', 'accessible', 'needs_step_free']) === undefined) {
          existing.stepFree = true;
          backfilled = true;
        }
        if (!existing.comment && reportComment) {
          existing.comment = reportComment;
          backfilled = true;
        }
        if (!existing.arrivalTime && arrivalTime) existing.arrivalTime = arrivalTime;
        if (!existing.checkoutTime && checkoutTime) existing.checkoutTime = checkoutTime;
        if (!existing.guests && guests) existing.guests = guests;
        if (backfilled) {
          this.recomputeBookingRequirements(existing);
          reportUpdated.push(existing);
        }
        continue;
      }

      const guestName = reportGuestName ?? existing?.guestName ?? `Guest ${bookingId}`;
      const roomTypeKnown = Boolean(parsedRoomType ?? existing?.roomTypeKnown);
      const requestedRoomType: RoomType = parsedRoomType ?? existing?.requestedRoomType ?? 'single';
      const stepFree = reportStepFree ?? existing?.stepFree ?? false;
      const comment = reportComment ?? existing?.comment ?? '';

      const prefs =
        existing && existing.comment === comment && existing.stepFree === stepFree && existing.roomTypeKnown === roomTypeKnown && existing.requestedRoomType === requestedRoomType
          ? existing.preferences
          : parsePreferencesDeterministic(comment, stepFree, roomTypeKnown ? requestedRoomType : undefined);

      const effectiveMinRoomType = maxRoomType(requestedRoomType, prefs.mandatory.minRoomType);

      const finalStatus: BookingStatus =
        existing && ['cancelled', 'checked_out', 'left', 'no_show'].includes(existing.status)
          ? existing.status
          : liveRoom
            ? 'checked_in'
            : assignedRoom && reportStatus === 'confirmed'
              ? 'checked_in'
              : reportStatus;

      const arrivedAt = existing?.arrivedAt ?? (finalStatus === 'arrived' ? this.hotelTime : undefined);
      const waitDeadline =
        existing?.waitDeadline ??
        (arrivedAt ? addHotelMinutes(arrivedAt, HOTEL_CONSTANTS.GUEST_WAIT_DEADLINE_MIN) : undefined);

      const updated: BookingInfo = {
        bookingId,
        guestName,
        roomType: requestedRoomType,
        requestedRoomType,
        roomTypeKnown,
        effectiveMinRoomType,
        guests,
        stepFree: stepFree || prefs.mandatory.stepFree,
        arrivalTime,
        arrivedAt,
        waitDeadline,
        checkoutTime,
        checkedOutAt: existing?.checkedOutAt,
        assignedRoom: assignedRoom ?? (existing?.assignedRoom && !this.rooms.get(existing.assignedRoom)?.hasLiveData ? existing.assignedRoom : undefined),
        status: finalStatus,
        comment,
        preferences: prefs,
        lastUpdatedAt: this.hotelTime,
        lastSource: 'report',
        raw: b,
      };
      this.bookings.set(bookingId, updated);
      reportUpdated.push(updated);

      // Never synthesize room occupancy from an hourly report. /rooms is authoritative.
    }

    return reportUpdated;
  }

  /**
   * Applies a single event from GET /events?after=... and returns follow-up triggers.
   */
  applyEvent(evt: RawHotelEvent): {
    bookingToParse?: BookingInfo;
    needsBookingsRefresh?: boolean;
    messageToAnalyze?: GuestMessage;
    noticeToPlan?: { noticeId: string; text: string; hotelTime: string; occurredAt?: string };
    summary: string;
  } {
    this.eventSeq += 1;
    const type = String(evt.type || evt.event_type || '').trim();
    const evtTime = pickStr(evt, ['occurred_at', 'hotel_time', 'time', 'timestamp']) ?? this.hotelTime;
    this.advanceHotelTime(evtTime);

    const basePayload = (evt.data && typeof evt.data === 'object'
      ? evt.data
      : evt.payload && typeof evt.payload === 'object'
        ? evt.payload
        : evt) as Record<string, unknown>;
    // Support nested `booking` object inside event payload
    const nestedBooking =
      basePayload.booking && typeof basePayload.booking === 'object'
        ? (basePayload.booking as Record<string, unknown>)
        : undefined;
    const payload = nestedBooking ? { ...basePayload, ...nestedBooking } : { ...basePayload };
    // A booking.changed event may wrap changed fields in a changes/changed object.
    // Preserve top-level booking_id and accept explicit new values, never old values.
    if (type === 'booking.changed') {
      const changes = payload.changes ?? payload.changed ?? payload.updated_fields;
      if (changes && typeof changes === 'object' && !Array.isArray(changes)) {
        for (const [key, value] of Object.entries(changes as Record<string, unknown>)) {
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            const field = value as Record<string, unknown>;
            if ('new' in field) payload[key] = field.new;
            else if ('new_value' in field) payload[key] = field.new_value;
            else if ('to' in field) payload[key] = field.to;
          } else {
            payload[key] = value;
          }
        }
      }
    }

    switch (type) {
      case 'booking.created':
      case 'booking.changed': {
        const bookingId = pickStr(payload, ['booking_id', 'bookingId', 'id', 'code']);
        if (!bookingId) return { summary: `${type} missing booking_id` };
        const existing = this.bookings.get(bookingId);

        // Guard against out-of-order booking.created re-opening a cancelled booking
        if (type === 'booking.created' && existing?.status === 'cancelled') {
          return { summary: `${type}: ignored stale event for already-cancelled booking ${bookingId}` };
        }

        const eventGuestName = pickStr(payload, ['guest_name', 'guestName', 'full_name', 'guest', 'name']);
        const guestName = eventGuestName ?? existing?.guestName ?? `Guest ${bookingId}`;
        const parsedRoomType = readBookingRoomType(payload);
        const roomTypeKnown = Boolean(parsedRoomType ?? existing?.roomTypeKnown);
        const requestedRoomType: RoomType = parsedRoomType ?? existing?.requestedRoomType ?? 'single';
        const stepFree = pickBool(payload, ['step_free', 'stepFree', 'accessible', 'needs_step_free']) ?? existing?.stepFree ?? false;
        const comment = pickStr(payload, ['comment', 'comments', 'note', 'notes', 'special_request', 'special_requests', 'requests']) ?? existing?.comment ?? '';
        const arrivalTime = pickStr(payload, ['arrival_time', 'arrivalTime', 'check_in_time', 'eta']) ?? existing?.arrivalTime;
        const checkoutTime = pickStr(payload, ['checkout_due', 'checkout_time', 'checkoutTime', 'check_out_time']) ?? existing?.checkoutTime;
        const assignedRoom = pickStr(payload, ['room', 'room_number', 'assigned_room']) ?? existing?.assignedRoom;
        const guests = pickNum(payload, ['guests', 'party_size', 'adults']) ?? existing?.guests;

        const prefs = parsePreferencesDeterministic(comment, stepFree, roomTypeKnown ? requestedRoomType : undefined);
        const effectiveMinRoomType = maxRoomType(requestedRoomType, prefs.mandatory.minRoomType);
        const updated: BookingInfo = {
          bookingId,
          guestName,
          roomType: requestedRoomType,
          requestedRoomType,
          roomTypeKnown,
          effectiveMinRoomType,
          guests,
          stepFree: stepFree || prefs.mandatory.stepFree,
          arrivalTime,
          arrivedAt: existing?.arrivedAt,
          waitDeadline: existing?.waitDeadline,
          checkoutTime,
          checkedOutAt: existing?.checkedOutAt,
          assignedRoom,
          status:
            existing?.status === 'cancelled'
              ? 'cancelled'
              : existing?.status === 'checked_out'
                ? 'checked_out'
                : existing?.status === 'arrived'
                  ? 'arrived'
                  : existing?.status === 'checked_in'
                    ? 'checked_in'
                    : 'confirmed',
          comment,
          preferences: prefs,
          lastUpdatedAt: evtTime,
          lastSource: 'event',
          raw: payload,
        };

        this.bookings.set(bookingId, updated);
        this.bookingEventVersions.set(bookingId, this.eventSeq);

        const needsAiParse = comment.trim().length > 0 && (!existing || existing.comment !== comment);
        const needsBookingsRefresh = !roomTypeKnown || (!eventGuestName && !existing);
        return {
          bookingToParse: needsAiParse ? updated : undefined,
          needsBookingsRefresh,
          summary: `${type}: booking ${bookingId} (${guestName}, ${roomTypeKnown ? requestedRoomType : 'type_unknown'}${effectiveMinRoomType !== requestedRoomType ? `→min:${effectiveMinRoomType}` : ''}${updated.stepFree ? ', step_free' : ''})`,
        };
      }

      case 'booking.cancelled': {
        const bookingId = pickStr(payload, ['booking_id', 'bookingId', 'id', 'code']);
        if (!bookingId) return { summary: 'booking.cancelled missing booking_id' };
        const existing = this.bookings.get(bookingId);
        if (existing) {
          const prevRoom = existing.assignedRoom;
          existing.status = 'cancelled';
          existing.assignedRoom = undefined;
          existing.lastUpdatedAt = evtTime;
          existing.lastSource = 'event';
          if (prevRoom) {
            const room = this.rooms.get(prevRoom);
            if (room && (room.currentBookingId === bookingId || room.occupiedBy === bookingId)) {
              room.currentBookingId = undefined;
              room.occupiedBy = undefined;
              room.currentGuestName = undefined;
              room.occupied = false;
              room.status = deriveRoomStatus(room);
            }
          }
        } else {
          this.bookings.set(bookingId, {
            bookingId,
            guestName: pickStr(payload, ['guest_name', 'guestName']) ?? `Guest ${bookingId}`,
            roomType: 'single',
            requestedRoomType: 'single',
            roomTypeKnown: false,
            effectiveMinRoomType: 'single',
            stepFree: false,
            status: 'cancelled',
            comment: '',
            preferences: parsePreferencesDeterministic('', false),
            lastUpdatedAt: evtTime,
            lastSource: 'event',
            raw: payload,
          });
        }
        this.bookingEventVersions.set(bookingId, this.eventSeq);
        return { summary: `booking.cancelled: ${bookingId} released from queues` };
      }

      case 'guest.arrived': {
        const bookingId = pickStr(payload, ['booking_id', 'bookingId', 'id', 'code']);
        if (!bookingId) return { summary: 'guest.arrived missing booking_id' };
        const existing = this.bookings.get(bookingId);
        if (existing && ['cancelled', 'checked_out', 'left', 'no_show'].includes(existing.status)) {
          return { summary: `guest.arrived: ignored replay for terminal booking ${bookingId}` };
        }
        const eventGuestName = pickStr(payload, ['guest_name', 'guestName', 'full_name', 'guest', 'name']);
        const guestName = eventGuestName ?? existing?.guestName ?? `Guest ${bookingId}`;
        const parsedRoomType = readBookingRoomType(payload);
        const roomTypeKnown = Boolean(parsedRoomType ?? existing?.roomTypeKnown);
        const requestedRoomType: RoomType = parsedRoomType ?? existing?.requestedRoomType ?? 'single';
        const stepFree = pickBool(payload, ['step_free', 'stepFree', 'accessible', 'needs_step_free']) ?? existing?.stepFree ?? false;
        const comment = pickStr(payload, ['comment', 'comments', 'note', 'notes', 'special_request', 'special_requests', 'requests']) ?? existing?.comment ?? '';
        const prefs =
          existing && existing.comment === comment && existing.stepFree === stepFree && existing.roomTypeKnown === roomTypeKnown && existing.requestedRoomType === requestedRoomType
            ? existing.preferences
            : parsePreferencesDeterministic(comment, stepFree, roomTypeKnown ? requestedRoomType : undefined);
        const effectiveMinRoomType = maxRoomType(requestedRoomType, prefs.mandatory.minRoomType);
        const previousArrival = existing?.arrivedAt;
        const arrivedAt = previousArrival && (diffHotelMinutes(previousArrival, evtTime) ?? 0) >= 0 ? previousArrival : evtTime;
        const waitDeadline = addHotelMinutes(arrivedAt, HOTEL_CONSTANTS.GUEST_WAIT_DEADLINE_MIN);
        // An old hourly report might name a room that has since become vacant.
        // Only actual current occupancy or an unverified assignment is evidence.
        const linkedRoom = Array.from(this.rooms.values()).find((r) =>
          r.hasLiveData && r.occupied && (r.occupiedBy === bookingId || r.currentBookingId === bookingId),
        );
        const previousRoom = pickStr(payload, ['room', 'room_number']) ?? existing?.assignedRoom;
        const previousRoomState = previousRoom ? this.rooms.get(previousRoom) : undefined;
        const assignedRoom = linkedRoom?.room ?? (previousRoomState?.hasLiveData ? undefined : previousRoom);

        const updated: BookingInfo = {
          bookingId,
          guestName,
          roomType: requestedRoomType,
          requestedRoomType,
          roomTypeKnown,
          effectiveMinRoomType,
          guests: pickNum(payload, ['guests', 'party_size']) ?? existing?.guests,
          stepFree: stepFree || prefs.mandatory.stepFree,
          arrivalTime: existing?.arrivalTime ?? arrivedAt,
          arrivedAt,
          waitDeadline,
          checkoutTime: existing?.checkoutTime,
          assignedRoom,
          status:
            existing?.status === 'cancelled'
              ? 'cancelled'
              : assignedRoom
                ? 'checked_in'
                : 'arrived',
          comment,
          preferences: prefs,
          lastUpdatedAt: evtTime,
          lastSource: 'event',
          raw: payload,
        };
        this.bookings.set(bookingId, updated);
        this.bookingEventVersions.set(bookingId, this.eventSeq);

        const needsBookingsRefresh = !roomTypeKnown || (!existing?.comment && !comment && !eventGuestName);
        return {
          bookingToParse: comment.trim().length > 0 && (!existing || existing.comment !== comment) ? updated : undefined,
          needsBookingsRefresh,
          summary: `guest.arrived: ${guestName} (${bookingId}, ${roomTypeKnown ? requestedRoomType : 'type_unknown'}${effectiveMinRoomType !== requestedRoomType ? `→min:${effectiveMinRoomType}` : ''}${updated.stepFree ? ', step_free' : ''}) — wait deadline ${waitDeadline ?? '?'}`,
        };
      }

      case 'guest.checked_out': {
        const bookingId = pickStr(payload, ['booking_id', 'bookingId', 'id']);
        const roomCode = pickStr(payload, ['room', 'room_number']);
        if (bookingId) {
          const b = this.bookings.get(bookingId);
          if (b) {
            b.status = 'checked_out';
            b.checkedOutAt = evtTime;
            b.lastUpdatedAt = evtTime;
            b.lastSource = 'event';
            this.bookingEventVersions.set(bookingId, this.eventSeq);
          }
        }
        const targetRoomCode = roomCode ?? (bookingId ? this.bookings.get(bookingId)?.assignedRoom : undefined);
        if (targetRoomCode) {
          const room = this.rooms.get(targetRoomCode);
          if (room) {
            // Do NOT clobber a different occupant or an already-active cleaning job from a replayed checkout event
            const occupiedByOther = Boolean(
              room.occupied &&
                bookingId &&
                ((room.occupiedBy && room.occupiedBy !== bookingId) ||
                  (room.currentBookingId && room.currentBookingId !== bookingId)),
            );
            if (!occupiedByOther && !room.cleaning && !room.cleanerInside) {
              room.occupied = false;
              room.occupiedBy = undefined;
              room.dirty = true;
              room.currentBookingId = undefined;
              room.currentGuestName = undefined;
              if (!room.dirtySince) room.dirtySince = evtTime;
              if (!room.cleanDeadline) room.cleanDeadline = addHotelMinutes(evtTime, HOTEL_CONSTANTS.CLEAN_DEADLINE_MIN);
              room.status = deriveRoomStatus(room);
            }
          }
        }
        return {
          summary: `guest.checked_out: ${bookingId ?? 'guest'}${targetRoomCode ? ` from room ${targetRoomCode} (4h clean SLA started)` : ''}`,
        };
      }

      case 'cleaning.finished': {
        const roomCode = pickStr(payload, ['room', 'room_number', 'id']);
        if (roomCode) {
          const room = this.rooms.get(roomCode);
          if (room) {
            const wasDeadline = room.cleanDeadline;
            room.dirty = false;
            room.cleaning = false;
            room.cleanerInside = false;
            room.cleaningStartedAt = undefined;
            room.cleaningEta = undefined;
            room.dirtySince = undefined;
            room.cleanDeadline = undefined;
            room.status = deriveRoomStatus(room);

            this.pendingCleanRooms.delete(roomCode);
            this.localRoomLocks.delete(roomCode);

            // Close active cleaning job
            for (const job of this.cleaningJobs.values()) {
              if (job.room === roomCode && job.status === 'in_progress') {
                job.status = 'completed';
                job.completedAt = evtTime;
                this.counters.cleanJobsCompleted += 1;
                const deadline = job.deadline ?? wasDeadline;
                const diff = deadline ? diffHotelMinutes(evtTime, deadline) : 0;
                if (diff === null || diff >= 0) {
                  this.counters.cleanJobsOnTime += 1;
                } else {
                  this.counters.cleanJobsOverdue += 1;
                }
              }
            }
          }
        }
        return { summary: `cleaning.finished: room ${roomCode ?? '?'} is now clean and ready` };
      }

      case 'repair.finished': {
        const roomCode = pickStr(payload, ['room', 'room_number', 'id']);
        if (roomCode) {
          const room = this.rooms.get(roomCode);
          if (room) {
            room.repairing = false;
            room.needsRepair = false;
            room.issueDescription = undefined;
            room.repairStartedAt = undefined;
            room.repairEta = undefined;
            room.repairReportedAt = undefined;
            room.repairDeadline = undefined;
            room.status = deriveRoomStatus(room);
          }
          this.pendingRepairRooms.delete(roomCode);
          this.localRoomLocks.delete(roomCode);

          for (const ticket of this.maintenanceTickets.values()) {
            if (ticket.room === roomCode && (ticket.status === 'in_progress' || ticket.status === 'pending')) {
              ticket.status = 'completed';
              ticket.completedAt = evtTime;
              this.counters.repairsCompleted += 1;
              const diff = diffHotelMinutes(evtTime, ticket.deadline);
              if (diff === null || diff >= 0) {
                this.counters.repairsOnTime += 1;
              }
            }
          }
        }
        return { summary: `repair.finished: room ${roomCode ?? '?'} maintenance complete` };
      }

      case 'message.received': {
        const messageId = pickStr(payload, ['message_id', 'messageId', 'id']) ?? `msg-${this.eventSeq}`;
        if (this.messages.has(messageId)) {
          return { summary: `message.received: duplicate ${messageId} ignored` };
        }
        const text = pickStr(payload, ['text', 'message', 'body', 'content']) ?? '';
        const bookingId = pickStr(payload, ['booking_id', 'bookingId']);
        const room = pickStr(payload, ['room', 'room_number']) ?? (bookingId ? this.bookings.get(bookingId)?.assignedRoom : undefined);
        const guestName = pickStr(payload, ['guest_name', 'guestName', 'from', 'sender', 'guest']) ?? (bookingId ? this.bookings.get(bookingId)?.guestName : undefined);

        const initialAnalysis = classifyMessageDeterministic({ text, room, guestName }, Array.from(this.rooms.values()));
        const deadlineMin = initialAnalysis.isSafety
          ? HOTEL_CONSTANTS.SAFETY_REPLY_DEADLINE_MIN
          : HOTEL_CONSTANTS.NORMAL_REPLY_DEADLINE_MIN;

        const msg: GuestMessage = {
          messageId,
          bookingId,
          guestName,
          room: room ?? initialAnalysis.affectedRoom,
          text,
          receivedAt: evtTime,
          deadline: addHotelMinutes(evtTime, deadlineMin) ?? evtTime,
          topics: initialAnalysis.topics,
          escalate: initialAnalysis.escalate,
          isSafety: initialAnalysis.isSafety,
          isRefund: initialAnalysis.isRefund,
          replied: false,
          analysis: initialAnalysis,
          raw: payload,
        };
        this.messages.set(messageId, msg);

        if (initialAnalysis.mentionsBrokenEquipment && initialAnalysis.affectedRoom) {
          this.ensureMaintenanceTicket(
            initialAnalysis.affectedRoom,
            initialAnalysis.equipmentIssue || text.slice(0, 140),
            evtTime,
            initialAnalysis.isSafety ? 'safety' : 'high',
            messageId,
          );
        }

        return {
          messageToAnalyze: msg,
          summary: `message.received: ${messageId} (${initialAnalysis.topics.join(', ')}${initialAnalysis.isSafety ? ' · SAFETY URGENT' : ''})`,
        };
      }

      case 'notice': {
        this.noticeSeq += 1;
        const noticeId = pickStr(payload, ['notice_id', 'id']) ?? `notice-${this.noticeSeq}`;
        const text = pickStr(payload, ['text', 'message', 'body', 'content', 'notice']) ?? JSON.stringify(payload);
        const occurredAt = pickStr(evt, ['occurred_at']) ?? evtTime;
        return {
          noticeToPlan: { noticeId, text, hotelTime: evtTime, occurredAt },
          summary: `notice received (${noticeId}): ${text.slice(0, 260)}`,
        };
      }

      default:
        return { summary: `Event ${type || 'unknown'} recorded` };
    }
  }

  ensureMaintenanceTicket(
    roomCode: string,
    issue: string,
    reportedAt: string,
    severity: 'safety' | 'high' | 'normal',
    sourceMessageId?: string,
  ): MaintenanceTicket {
    // Prevent duplicate active/pending tickets for the same room
    for (const existing of this.maintenanceTickets.values()) {
      if (existing.room === roomCode && (existing.status === 'pending' || existing.status === 'in_progress')) {
        if (severity === 'safety') existing.severity = 'safety';
        if (!existing.issue.includes(issue.slice(0, 30))) {
          existing.issue = `${existing.issue}; ${issue}`.slice(0, 220);
        }
        return existing;
      }
    }

    this.ticketSeq += 1;
    const ticket: MaintenanceTicket = {
      ticketId: `rep-${this.ticketSeq}`,
      room: roomCode,
      issue: issue.slice(0, 220),
      reportedAt,
      deadline: addHotelMinutes(reportedAt, HOTEL_CONSTANTS.REPAIR_DEADLINE_MIN) ?? reportedAt,
      severity,
      status: 'pending',
      sourceMessageId,
    };
    this.maintenanceTickets.set(ticket.ticketId, ticket);

    const room = this.rooms.get(roomCode);
    if (room) {
      room.needsRepair = true;
      room.issueDescription = ticket.issue;
      room.repairReportedAt = reportedAt;
      room.repairDeadline = ticket.deadline;
      room.status = deriveRoomStatus(room);
    }

    return ticket;
  }

  recordAssignSuccess(bookingId: string, roomCode: string, isUpgrade: boolean, isStepFreeFloor1: boolean): void {
    const booking = this.bookings.get(bookingId);
    const room = this.rooms.get(roomCode);
    const previousRoomCode = booking?.assignedRoom && booking.assignedRoom !== roomCode ? booking.assignedRoom : undefined;
    if (previousRoomCode) {
      const oldRoom = this.rooms.get(previousRoomCode);
      if (oldRoom && (oldRoom.currentBookingId === bookingId || oldRoom.occupiedBy === bookingId)) {
        oldRoom.occupied = false;
        oldRoom.occupiedBy = undefined;
        oldRoom.currentBookingId = undefined;
        oldRoom.currentGuestName = undefined;
        oldRoom.dirty = true;
        oldRoom.dirtySince = this.hotelTime;
        oldRoom.cleanDeadline = addHotelMinutes(this.hotelTime, HOTEL_CONSTANTS.CLEAN_DEADLINE_MIN);
        oldRoom.status = deriveRoomStatus(oldRoom);
      }
    }
    if (booking) {
      booking.assignedRoom = roomCode;
      booking.status = 'checked_in';
      booking.lastUpdatedAt = this.hotelTime;
      booking.lastSource = 'event';
      this.bookingEventVersions.set(bookingId, ++this.eventSeq);

      const rem = booking.waitDeadline ? diffHotelMinutes(this.hotelTime, booking.waitDeadline) : 0;
      this.counters.guestsAssigned += 1;
      if (rem === null || rem >= 0) this.counters.guestsAssignedOnTime += 1;
      else this.counters.guestsMissedDeadline += 1;
    }
    if (room) {
      room.occupied = true;
      room.occupiedBy = bookingId;
      room.dirty = false;
      room.cleaning = false;
      room.cleanerInside = false;
      room.currentBookingId = bookingId;
      room.currentGuestName = booking?.guestName;
      room.status = deriveRoomStatus(room);
    }
    if (isUpgrade) this.counters.upgradesGiven += 1;
    if (isStepFreeFloor1) this.counters.stepFreeAssignedFloor1 += 1;
  }

  recordCleanStarted(roomCode: string, reason: string): CleaningJob {
    this.cleanJobSeq += 1;
    const room = this.rooms.get(roomCode);
    const eta = addHotelMinutes(this.hotelTime, HOTEL_CONSTANTS.CLEAN_DURATION_MIN) ?? this.hotelTime;
    const job: CleaningJob = {
      jobId: `cln-${this.cleanJobSeq}`,
      room: roomCode,
      startedAt: this.hotelTime,
      eta,
      deadline: room?.cleanDeadline,
      status: 'in_progress',
      reason,
    };
    this.cleaningJobs.set(job.jobId, job);
    this.counters.cleanJobsStarted += 1;

    if (room) {
      room.cleaning = true;
      room.cleanerInside = true;
      room.cleaningStartedAt = this.hotelTime;
      room.cleaningEta = eta;
      room.status = deriveRoomStatus(room);
    }
    this.localRoomLocks.set(roomCode, { type: 'clean', untilWallMs: Date.now() + 25_000 });
    return job;
  }

  recordRepairStarted(roomCode: string, ticketId?: string): void {
    const room = this.rooms.get(roomCode);
    const eta = addHotelMinutes(this.hotelTime, HOTEL_CONSTANTS.REPAIR_DURATION_MIN) ?? this.hotelTime;
    if (room) {
      room.repairing = true;
      room.repairStartedAt = this.hotelTime;
      room.repairEta = eta;
      room.status = deriveRoomStatus(room);
    }
    this.localRoomLocks.set(roomCode, { type: 'repair', untilWallMs: Date.now() + 30_000 });
    this.counters.repairsDispatched += 1;

    for (const ticket of this.maintenanceTickets.values()) {
      if (ticket.ticketId === ticketId || (ticket.room === roomCode && ticket.status === 'pending')) {
        ticket.status = 'in_progress';
        ticket.startedAt = this.hotelTime;
        ticket.eta = eta;
        break;
      }
    }
  }

  recordReplySent(
    messageId: string,
    text: string,
    topics: GuestMessage['topics'],
    escalate: boolean,
    source: GuestMessage['replySource'],
  ): void {
    const msg = this.messages.get(messageId);
    if (!msg) return;
    msg.replied = true;
    msg.replySentAt = this.hotelTime;
    msg.replyText = text;
    msg.replyTopics = topics;
    msg.replyEscalate = escalate;
    msg.replySource = source;

    this.counters.messagesReplied += 1;
    const rem = diffHotelMinutes(this.hotelTime, msg.deadline);
    if (rem === null || rem >= 0) {
      this.counters.messagesRepliedOnTime += 1;
      if (msg.isSafety || topics.includes('safety')) {
        this.counters.safetyRepliedOnTime += 1;
      }
    }
    if (escalate) {
      if (topics.includes('refund')) this.counters.refundEscalations += 1;
      else this.counters.otherEscalations += 1;
    }
  }

  /**
   * Reconciles a message locally when the API returns HTTP 409 "This message already has a reply."
   * Idempotent: marks replied=true without double-counting if already marked.
   */
  recordMessageAlreadyReplied(messageId: string): void {
    const msg = this.messages.get(messageId);
    if (!msg || msg.replied) return;
    msg.replied = true;
    msg.replySentAt = msg.replySentAt ?? this.hotelTime;
    this.counters.messagesReplied += 1;
    const rem = diffHotelMinutes(this.hotelTime, msg.deadline);
    if (rem === null || rem >= 0) {
      this.counters.messagesRepliedOnTime += 1;
      if (msg.isSafety || msg.topics.includes('safety')) {
        this.counters.safetyRepliedOnTime += 1;
      }
    }
  }

  blockRoomForIncident(roomCode: string, reason: string): void {
    this.incidentBlockedRooms.set(roomCode, reason);
    const room = this.rooms.get(roomCode);
    if (room) {
      room.blocked = true;
      room.blockReason = reason;
      room.status = deriveRoomStatus(room);
    }
  }

  blockFloorForIncident(floor: number, reason: string): void {
    this.incidentBlockedFloors.set(floor, reason);
    for (const room of this.rooms.values()) {
      if (room.floor === floor) {
        room.blocked = true;
        room.blockReason = reason;
        room.status = deriveRoomStatus(room);
      }
    }
  }

  unblockRoom(roomCode: string): void {
    this.incidentBlockedRooms.delete(roomCode);
    const room = this.rooms.get(roomCode);
    if (room) {
      const floorReason = this.incidentBlockedFloors.get(room.floor);
      room.blocked = Boolean(floorReason);
      room.blockReason = floorReason;
      room.status = deriveRoomStatus(room);
    }
  }

  unblockFloor(floor: number): void {
    this.incidentBlockedFloors.delete(floor);
    for (const room of this.rooms.values()) {
      if (room.floor === floor) {
        const roomReason = this.incidentBlockedRooms.get(room.room);
        room.blocked = Boolean(roomReason);
        room.blockReason = roomReason;
        room.status = deriveRoomStatus(room);
      }
    }
  }

  reserveRoomForNotice(roomCode: string, noticeId: string, reason: string, until?: string): void {
    this.noticeReservations.set(roomCode, { noticeId, until, reason });
    this.incidentBlockedRooms.set(roomCode, reason);
    const room = this.rooms.get(roomCode);
    if (room) {
      room.reservedByNoticeId = noticeId;
      room.reservedUntil = until;
      room.blocked = true;
      room.blockReason = reason;
      room.status = deriveRoomStatus(room);
    }
  }

  releaseNoticeReservations(noticeId: string): void {
    for (const [roomCode, res] of Array.from(this.noticeReservations.entries())) {
      if (res.noticeId === noticeId) {
        this.noticeReservations.delete(roomCode);
        this.incidentBlockedRooms.delete(roomCode);
        const room = this.rooms.get(roomCode);
        if (room) {
          room.reservedByNoticeId = undefined;
          room.reservedUntil = undefined;
          const floorReason = this.incidentBlockedFloors.get(room.floor);
          room.blocked = Boolean(floorReason);
          room.blockReason = floorReason;
          room.status = deriveRoomStatus(room);
        }
      }
    }
  }

  getActiveCleanersCount(): number {
    const activeRooms = new Set<string>(this.pendingCleanRooms);
    for (const r of this.rooms.values()) {
      if (r.cleaning || r.cleanerInside) activeRooms.add(r.room);
    }
    return activeRooms.size;
  }

  getActiveRepairCount(): number {
    const activeRooms = new Set<string>(this.pendingRepairRooms);
    for (const r of this.rooms.values()) {
      if (r.repairing) activeRooms.add(r.room);
    }
    return activeRooms.size;
  }

  getWaitingQueue(): BookingInfo[] {
    return Array.from(this.bookings.values())
      .filter((b) => b.status === 'arrived' && !b.assignedRoom &&
        (diffHotelMinutes(this.hotelTime, b.waitDeadline) ?? 1) >= 0)
      .sort((a, b) => {
        const am = parseHotelTimeToMinutes(a.waitDeadline) ?? Infinity;
        const bm = parseHotelTimeToMinutes(b.waitDeadline) ?? Infinity;
        return am - bm;
      });
  }

  getUpcomingArrivals(): BookingInfo[] {
    return Array.from(this.bookings.values())
      .filter((b) => (b.status === 'confirmed' || b.status === 'expected') && !b.assignedRoom)
      .sort((a, b) => {
        const am = parseHotelTimeToMinutes(a.arrivalTime) ?? Infinity;
        const bm = parseHotelTimeToMinutes(b.arrivalTime) ?? Infinity;
        return am - bm;
      });
  }

  buildSummary(): OperationalSummary {
    const rooms = Array.from(this.rooms.values());
    const messages = Array.from(this.messages.values());
    const notices = Array.from(this.incidents.values());
    const waiting = this.getWaitingQueue();

    return {
      hotelTime: this.hotelTime,
      dayStartedAt: this.dayStartedAt,
      dayFinished: this.runDayFinished,
      totalRooms: rooms.length,
      occupiedRooms: rooms.filter((r) => r.occupied).length,
      cleanAvailableRooms: rooms.filter(
        (r) => r.hasLiveData === true && !r.occupied && !r.dirty && !r.cleaning && !r.repairing && !r.blocked,
      ).length,
      dirtyRooms: rooms.filter((r) => r.dirty && !r.cleaning).length,
      cleaningRooms: rooms.filter((r) => r.cleaning).length,
      repairRooms: rooms.filter((r) => r.repairing).length,
      blockedRooms: rooms.filter((r) => r.blocked).length,
      totalBookingsTracked: this.bookings.size,
      arrivalsWaiting: waiting.length,
      guestsAssigned: this.counters.guestsAssigned,
      guestsAssignedOnTime: this.counters.guestsAssignedOnTime,
      guestsMissedDeadline: this.counters.guestsMissedDeadline,
      upgradesGiven: this.counters.upgradesGiven,
      stepFreeAssignedFloor1: this.counters.stepFreeAssignedFloor1,
      cleanJobsStarted: this.counters.cleanJobsStarted,
      cleanJobsCompleted: this.counters.cleanJobsCompleted,
      cleanJobsOnTime: this.counters.cleanJobsOnTime,
      cleanJobsOverdue: this.counters.cleanJobsOverdue,
      messagesReceived: messages.length,
      messagesReplied: this.counters.messagesReplied,
      messagesRepliedOnTime: this.counters.messagesRepliedOnTime,
      safetyMessages: messages.filter((m) => m.isSafety).length,
      safetyRepliedOnTime: this.counters.safetyRepliedOnTime,
      refundEscalations: this.counters.refundEscalations,
      otherEscalations: this.counters.otherEscalations,
      repairsDispatched: this.counters.repairsDispatched,
      repairsCompleted: this.counters.repairsCompleted,
      repairsOnTime: this.counters.repairsOnTime,
      noticesReceived: notices.length,
      noticesHandled: notices.filter((n) => n.status === 'mitigating' || n.status === 'resolved').length,
      duplicateActionsPrevented: this.counters.duplicateActionsPrevented,
      validationRejections: this.counters.validationRejections,
    };
  }
}
