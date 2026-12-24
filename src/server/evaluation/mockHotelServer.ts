/**
 * Independent, isolated mock Azzurro Hotels API server implementing the documented
 * 8-endpoint contract in memory. Never touches the real API or HOTEL_API_KEY.
 */
import {
  ALLOWED_TOPICS,
  HOTEL_CONSTANTS,
  ROOM_TYPE_RANK,
  deriveRoomMeta,
  type MessageTopic,
  type RoomType,
} from '../../shared/types.ts';
import { addHotelMinutes, parseHotelTimeToMinutes } from '../../shared/time.ts';
import type { FetchLike } from '../hotelApiClient.ts';

export interface MockRoomState {
  room: string;
  floor: number;
  roomType: RoomType;
  occupiedBy: string | null;
  clean: boolean;
  dirtySince?: string;
  cleanDeadline?: string;
  cleanerInside: boolean;
  cleaningFinishAt?: string;
  repairing: boolean;
  repairFinishAt?: string;
  needsRepair: boolean;
  repairReportedAt?: string;
  repairDeadline?: string;
  repairIssue?: string;
}

export interface MockBooking {
  booking_id: string;
  guest_name: string;
  room_type: RoomType;
  step_free: boolean;
  comment: string;
  status: 'confirmed' | 'arrived' | 'checked_in' | 'checked_out' | 'cancelled' | 'left';
  arrival_time: string;
  checkout_time?: string;
  arrived_at?: string;
  wait_deadline?: string;
  room: string | null;
}

export interface MockMessage {
  message_id: string;
  booking_id?: string;
  guest_name?: string;
  room?: string;
  text: string;
  received_at: string;
  deadline: string;
  expected_topics: MessageTopic[];
  requires_escalate: boolean;
  is_safety: boolean;
  is_refund: boolean;
  replied: boolean;
  reply_count: number;
  reply_at?: string;
  reply_text?: string;
  reply_topics?: string[];
  reply_escalate?: boolean;
  replied_on_time?: boolean;
}

export interface MockNoticeObjective {
  notice_id: string;
  text: string;
  posted_at: string;
  deadline: string;
  hold_until?: string;
  rooms: string[];
  require_vacant: boolean;
  require_clean: boolean;
  require_repaired: boolean;
  require_unassigned_during_hold: boolean;
  no_clean_rooms?: string[];
  checked_at_deadline?: boolean;
  passed?: boolean;
  violation_reason?: string;
  hold_violated?: boolean;
}

export interface MockViolation {
  hotelTime: string;
  kind:
    | 'invalid_assign'
    | 'invalid_clean'
    | 'invalid_repair'
    | 'invalid_reply'
    | 'guest_left'
    | 'clean_overdue'
    | 'repair_overdue'
    | 'reply_overdue'
    | 'reply_duplicate'
    | 'bad_topic'
    | 'bad_escalate'
    | 'refund_promise'
    | 'notice_failed'
    | 'post_after_finish'
    | 'rate_limit_exceeded';
  detail: string;
}

export interface ScheduledSimEvent {
  at: string; // HH:MM
  type:
    | 'booking.created'
    | 'booking.changed'
    | 'booking.cancelled'
    | 'guest.arrived'
    | 'guest.checked_out'
    | 'message.received'
    | 'notice'
    | 'dirty_room'
    | 'break_room';
  data: Record<string, unknown>;
}

export interface MockHotelOptions {
  startTime?: string;
  endTime?: string;
  staleBookingsIntervalMin?: number;
  bookingPageSize?: number;
  enforceRateLimit?: boolean;
  injectHttpErrors?: {
    onEndpoint?: Record<string, { status: number; message: string; remaining: number }>;
    timeoutPostOnce?: { path: string; applyServerSide: boolean; triggered?: boolean };
  };
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function canonicalRooms(): Map<string, MockRoomState> {
  const map = new Map<string, MockRoomState>();
  for (let f = 1; f <= HOTEL_CONSTANTS.TOTAL_FLOORS; f += 1) {
    for (let u = 1; u <= HOTEL_CONSTANTS.ROOMS_PER_FLOOR; u += 1) {
      const code = `${f}0${u}`;
      const meta = deriveRoomMeta(code);
      map.set(code, {
        room: code,
        floor: meta.floor,
        roomType: meta.roomType,
        occupiedBy: null,
        clean: true,
        cleanerInside: false,
        repairing: false,
        needsRepair: false,
      });
    }
  }
  return map;
}

export class MockHotelServer {
  hotelTime: string;
  endTime: string;
  finished = false;
  inactiveDay409 = false;
  staleBookingsIntervalMin: number;
  enforceRateLimit: boolean;
  injectHttpErrors?: MockHotelOptions['injectHttpErrors'];

  rooms: Map<string, MockRoomState>;
  bookings = new Map<string, MockBooking>();
  messages = new Map<string, MockMessage>();
  notices: MockNoticeObjective[] = [];
  events: Array<{ event_id: number; type: string; occurred_at: string; hotel_time: string; data: Record<string, unknown> }> = [];
  violations: MockViolation[] = [];
  postCalls: Array<{ hotelTime: string; path: string; body: Record<string, unknown> }> = [];
  private requestTimestamps: number[] = [];

  private staleBookingsSnapshot: Array<Record<string, unknown>> = [];
  private lastSnapshotAtMin = -999;
  private readonly bookingPageSize?: number;
  private eventSeq = 0;
  private scheduled: ScheduledSimEvent[] = [];

  // Tracking metrics
  cleanJobsCompleted = 0;
  cleanJobsOverdue = 0;
  repairsCompleted = 0;
  repairsOverdue = 0;
  guestsAssigned = 0;
  guestsLeft = 0;
  guestsUpgraded = 0;
  relocations = 0;

  constructor(opts?: MockHotelOptions) {
    this.hotelTime = opts?.startTime ?? '06:00';
    this.endTime = opts?.endTime ?? '22:00';
    this.staleBookingsIntervalMin = opts?.staleBookingsIntervalMin ?? 60;
    this.bookingPageSize = opts?.bookingPageSize;
    this.enforceRateLimit = opts?.enforceRateLimit ?? false;
    this.injectHttpErrors = opts?.injectHttpErrors;
    this.rooms = canonicalRooms();
    this.refreshBookingsSnapshot();
  }

  seedBookings(list: MockBooking[]): void {
    for (const b of list) {
      this.bookings.set(b.booking_id, { ...b });
      if (b.room && b.status === 'checked_in') {
        const rm = this.rooms.get(b.room);
        if (rm) rm.occupiedBy = b.booking_id;
      }
    }
    this.refreshBookingsSnapshot();
  }

  scheduleEvents(list: ScheduledSimEvent[]): void {
    this.scheduled.push(...list);
    this.scheduled.sort((a, b) => a.at.localeCompare(b.at));
  }

  refreshBookingsSnapshot(): void {
    this.staleBookingsSnapshot = Array.from(this.bookings.values()).map((b) => ({
      booking_id: b.booking_id,
      guest_name: b.guest_name,
      room_type: b.room_type,
      step_free: b.step_free,
      comment: b.comment,
      status: b.status,
      arrival_time: b.arrival_time,
      checkout_time: b.checkout_time,
      room: b.room,
    }));
    this.lastSnapshotAtMin = parseHotelTimeToMinutes(this.hotelTime) ?? 0;
  }

  private emitEvent(type: string, data: Record<string, unknown>): void {
    this.eventSeq += 1;
    this.events.push({
      event_id: this.eventSeq,
      type,
      occurred_at: this.hotelTime,
      hotel_time: this.hotelTime,
      data,
    });
  }

  advanceTo(targetTime: string): void {
    const startMin = parseHotelTimeToMinutes(this.hotelTime) ?? 0;
    const endMin = parseHotelTimeToMinutes(targetTime) ?? startMin;
    for (let m = startMin; m <= endMin; m += 1) {
      const hh = String(Math.floor(m / 60)).padStart(2, '0');
      const mm = String(m % 60).padStart(2, '0');
      this.hotelTime = `${hh}:${mm}`;
      this.processMinuteTick(m);
    }
    if (endMin >= (parseHotelTimeToMinutes(this.endTime) ?? 1320)) {
      this.finished = true;
    }
  }

  private processMinuteTick(nowMin: number): void {
    // Refresh stale hourly booking report only once every staleBookingsIntervalMin
    if (nowMin - this.lastSnapshotAtMin >= this.staleBookingsIntervalMin) {
      this.refreshBookingsSnapshot();
    }

    // Complete cleaning & repair jobs
    for (const rm of this.rooms.values()) {
      if (rm.cleanerInside && rm.cleaningFinishAt && this.hotelTime >= rm.cleaningFinishAt) {
        rm.cleanerInside = false;
        rm.clean = true;
        rm.dirtySince = undefined;
        rm.cleanDeadline = undefined;
        rm.cleaningFinishAt = undefined;
        this.cleanJobsCompleted += 1;
        this.emitEvent('cleaning.finished', { room: rm.room });
      }
      if (rm.repairing && rm.repairFinishAt && this.hotelTime >= rm.repairFinishAt) {
        rm.repairing = false;
        rm.needsRepair = false;
        rm.repairReportedAt = undefined;
        rm.repairDeadline = undefined;
        rm.repairIssue = undefined;
        rm.repairFinishAt = undefined;
        this.repairsCompleted += 1;
        this.emitEvent('repair.finished', { room: rm.room });
      }
    }

    // Check scheduled events due at this exact hotel minute
    while (this.scheduled.length > 0 && this.scheduled[0].at <= this.hotelTime) {
      const ev = this.scheduled.shift()!;
      this.applyScheduledEvent(ev);
    }

    // Check guest 30-min wait deadlines
    for (const b of this.bookings.values()) {
      if (b.status === 'arrived' && !b.room && b.wait_deadline && this.hotelTime >= b.wait_deadline) {
        b.status = 'left';
        this.guestsLeft += 1;
        this.violations.push({
          hotelTime: this.hotelTime,
          kind: 'guest_left',
          detail: `${b.guest_name} (${b.booking_id}) waited 30m without a suitable room and left.`,
        });
      }
    }

    // Check overdue cleaning deadlines (4h)
    for (const rm of this.rooms.values()) {
      if (!rm.clean && !rm.occupiedBy && !rm.cleanerInside && rm.cleanDeadline && this.hotelTime > rm.cleanDeadline) {
        this.cleanJobsOverdue += 1;
        rm.cleanDeadline = undefined; // count once per dirty cycle
        this.violations.push({
          hotelTime: this.hotelTime,
          kind: 'clean_overdue',
          detail: `Room ${rm.room} exceeded 4-hour cleaning deadline.`,
        });
      }
    }

    // Check overdue repair deadlines (2h)
    for (const rm of this.rooms.values()) {
      if (rm.needsRepair && !rm.repairing && rm.repairDeadline && this.hotelTime > rm.repairDeadline) {
        this.repairsOverdue += 1;
        rm.repairDeadline = undefined;
        this.violations.push({
          hotelTime: this.hotelTime,
          kind: 'repair_overdue',
          detail: `Room ${rm.room} exceeded 2-hour repair deadline (${rm.repairIssue ?? 'fault'}).`,
        });
      }
    }

    // Check overdue guest message replies (30m safety / 2h normal)
    for (const msg of this.messages.values()) {
      if (!msg.replied && this.hotelTime > msg.deadline) {
        const alreadyLogged = this.violations.some((v) => v.kind === 'reply_overdue' && v.detail.includes(msg.message_id));
        if (!alreadyLogged) {
          this.violations.push({
            hotelTime: this.hotelTime,
            kind: 'reply_overdue',
            detail: `Message ${msg.message_id} (${msg.is_safety ? 'safety 30m' : 'normal 2h'}) missed reply deadline ${msg.deadline}.`,
          });
        }
      }
    }

    // Check unexpected notice objectives at deadline and throughout hold window
    for (const notice of this.notices) {
      if (!notice.checked_at_deadline && this.hotelTime >= notice.deadline) {
        notice.checked_at_deadline = true;
        const failures = this.evaluateNoticeNow(notice);
        if (failures.length > 0) {
          notice.passed = false;
          notice.violation_reason = failures.join('; ');
          this.violations.push({
            hotelTime: this.hotelTime,
            kind: 'notice_failed',
            detail: `Notice ${notice.notice_id} failed at deadline ${notice.deadline}: ${notice.violation_reason}`,
          });
        } else {
          notice.passed = true;
        }
      }
      if (
        notice.passed === true &&
        notice.hold_until &&
        notice.require_unassigned_during_hold &&
        this.hotelTime >= notice.deadline &&
        this.hotelTime < notice.hold_until
      ) {
        const failures = this.evaluateNoticeNow(notice);
        if (failures.length > 0 && !notice.hold_violated) {
          notice.hold_violated = true;
          notice.passed = false;
          notice.violation_reason = `Hold violated at ${this.hotelTime}: ${failures.join('; ')}`;
          this.violations.push({
            hotelTime: this.hotelTime,
            kind: 'notice_failed',
            detail: `Notice ${notice.notice_id} ${notice.violation_reason}`,
          });
        }
      }
    }
  }

  private evaluateNoticeNow(notice: MockNoticeObjective): string[] {
    const failures: string[] = [];
    for (const code of notice.rooms) {
      const rm = this.rooms.get(code);
      if (!rm) {
        failures.push(`Room ${code} missing`);
        continue;
      }
      if (notice.require_vacant && rm.occupiedBy) {
        failures.push(`Room ${code} still occupied by ${rm.occupiedBy}`);
      }
      if (notice.require_clean && (!rm.clean || rm.cleanerInside)) {
        failures.push(`Room ${code} not clean/ready (clean=${rm.clean}, cleaner_inside=${rm.cleanerInside})`);
      }
      if (notice.require_repaired && (rm.needsRepair || rm.repairing)) {
        failures.push(`Room ${code} not repaired (needsRepair=${rm.needsRepair}, repairing=${rm.repairing})`);
      }
    }
    return failures;
  }

  private applyScheduledEvent(ev: ScheduledSimEvent): void {
    const d = ev.data;
    if (ev.type === 'dirty_room') {
      const rm = this.rooms.get(String(d.room));
      if (rm) {
        rm.clean = false;
        rm.dirtySince = this.hotelTime;
        rm.cleanDeadline = addHotelMinutes(this.hotelTime, HOTEL_CONSTANTS.CLEAN_DEADLINE_MIN);
      }
      return;
    }
    if (ev.type === 'break_room') {
      const rm = this.rooms.get(String(d.room));
      if (rm) {
        rm.needsRepair = true;
        rm.repairReportedAt = this.hotelTime;
        rm.repairDeadline = addHotelMinutes(this.hotelTime, HOTEL_CONSTANTS.REPAIR_DEADLINE_MIN);
        rm.repairIssue = String(d.issue || 'Equipment fault');
      }
      return;
    }
    if (ev.type === 'booking.created') {
      const id = String(d.booking_id);
      const b: MockBooking = {
        booking_id: id,
        guest_name: String(d.guest_name ?? `Guest ${id}`),
        room_type: (d.room_type as RoomType) ?? 'single',
        step_free: Boolean(d.step_free),
        comment: String(d.comment ?? ''),
        status: 'confirmed',
        arrival_time: String(d.arrival_time ?? this.hotelTime),
        checkout_time: d.checkout_time ? String(d.checkout_time) : undefined,
        room: null,
      };
      this.bookings.set(id, b);
      // Emit full event payload matching official style
      this.emitEvent('booking.created', { ...d });
      return;
    }
    if (ev.type === 'booking.changed') {
      const id = String(d.booking_id);
      const b = this.bookings.get(id);
      if (b) {
        if (d.room_type) b.room_type = d.room_type as RoomType;
        if (typeof d.step_free === 'boolean') b.step_free = d.step_free;
        if (typeof d.comment === 'string') b.comment = d.comment;
        if (typeof d.guest_name === 'string') b.guest_name = d.guest_name;
      }
      this.emitEvent('booking.changed', { ...d });
      return;
    }
    if (ev.type === 'booking.cancelled') {
      const id = String(d.booking_id);
      const b = this.bookings.get(id);
      if (b) {
        if (b.room) {
          const rm = this.rooms.get(b.room);
          if (rm && rm.occupiedBy === id) rm.occupiedBy = null;
          b.room = null;
        }
        b.status = 'cancelled';
      }
      this.emitEvent('booking.cancelled', { ...d });
      return;
    }
    if (ev.type === 'guest.arrived') {
      const id = String(d.booking_id);
      let b = this.bookings.get(id);
      if (!b) {
        b = {
          booking_id: id,
          guest_name: String(d.guest_name ?? `Guest ${id}`),
          room_type: (d.room_type as RoomType) ?? 'single',
          step_free: Boolean(d.step_free),
          comment: String(d.comment ?? ''),
          status: 'arrived',
          arrival_time: this.hotelTime,
          arrived_at: this.hotelTime,
          wait_deadline: addHotelMinutes(this.hotelTime, HOTEL_CONSTANTS.GUEST_WAIT_DEADLINE_MIN),
          room: null,
        };
        this.bookings.set(id, b);
      } else {
        if (b.status === 'cancelled') {
          return;
        }
        b.status = 'arrived';
        b.arrived_at = this.hotelTime;
        b.wait_deadline = addHotelMinutes(this.hotelTime, HOTEL_CONSTANTS.GUEST_WAIT_DEADLINE_MIN);
      }
      // Option to omit room_type/guest_name on event payload (just like real Azzurro API!)
      this.emitEvent('guest.arrived', d.omitBookingDetails ? { booking_id: id } : { ...d });
      return;
    }
    if (ev.type === 'guest.checked_out') {
      const id = String(d.booking_id);
      const roomCode = String(d.room ?? this.bookings.get(id)?.room ?? '');
      const rm = this.rooms.get(roomCode);
      const b = this.bookings.get(id);
      if (b) {
        b.status = 'checked_out';
        b.room = null;
      }
      if (rm && rm.occupiedBy === id) {
        rm.occupiedBy = null;
        rm.clean = false;
        rm.dirtySince = this.hotelTime;
        rm.cleanDeadline = addHotelMinutes(this.hotelTime, HOTEL_CONSTANTS.CLEAN_DEADLINE_MIN);
      }
      this.emitEvent('guest.checked_out', { booking_id: id, room: roomCode });
      return;
    }
    if (ev.type === 'message.received') {
      const msg: MockMessage = {
        message_id: String(d.message_id),
        booking_id: d.booking_id ? String(d.booking_id) : undefined,
        guest_name: d.guest_name ? String(d.guest_name) : undefined,
        room: d.room ? String(d.room) : undefined,
        text: String(d.text ?? ''),
        received_at: this.hotelTime,
        deadline:
          addHotelMinutes(
            this.hotelTime,
            d.is_safety ? HOTEL_CONSTANTS.SAFETY_REPLY_DEADLINE_MIN : HOTEL_CONSTANTS.NORMAL_REPLY_DEADLINE_MIN,
          ) ?? this.hotelTime,
        expected_topics: Array.isArray(d.expected_topics) ? (d.expected_topics as MessageTopic[]) : ['question'],
        requires_escalate: Boolean(d.requires_escalate),
        is_safety: Boolean(d.is_safety),
        is_refund: Boolean(d.is_refund),
        replied: false,
        reply_count: 0,
      };
      this.messages.set(msg.message_id, msg);
      if (d.needs_repair && msg.room) {
        const rm = this.rooms.get(msg.room);
        if (rm && !rm.needsRepair) {
          rm.needsRepair = true;
          rm.repairReportedAt = this.hotelTime;
          rm.repairDeadline = addHotelMinutes(this.hotelTime, HOTEL_CONSTANTS.REPAIR_DEADLINE_MIN);
          rm.repairIssue = msg.text.slice(0, 120);
        }
      }
      this.emitEvent('message.received', {
        message_id: msg.message_id,
        booking_id: msg.booking_id,
        guest_name: msg.guest_name,
        room: msg.room,
        text: msg.text,
      });
      return;
    }
    if (ev.type === 'notice') {
      const objective = d.objective as MockNoticeObjective | undefined;
      if (objective) {
        this.notices.push({ ...objective });
      }
      this.emitEvent('notice', {
        notice_id: String(d.notice_id ?? `N-${this.eventSeq + 1}`),
        text: String(d.text ?? ''),
      });
    }
  }

  get activeCleanersCount(): number {
    let count = 0;
    for (const rm of this.rooms.values()) {
      if (rm.cleanerInside) count += 1;
    }
    return count;
  }

  get activeRepairCount(): number {
    let count = 0;
    for (const rm of this.rooms.values()) {
      if (rm.repairing) count += 1;
    }
    return count;
  }

  createFetch(): FetchLike {
    return async (url: string, init?: RequestInit): Promise<Response> => {
      const parsed = new URL(url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = parsed.pathname.replace(/^\/api\/hotel\/v1/, '');

      // Optional rate limit check (5 req/s official cap)
      if (this.enforceRateLimit) {
        const now = Date.now();
        this.requestTimestamps = this.requestTimestamps.filter((t) => now - t < 1000);
        this.requestTimestamps.push(now);
        if (this.requestTimestamps.length > 5) {
          this.violations.push({
            hotelTime: this.hotelTime,
            kind: 'rate_limit_exceeded',
            detail: `Exceeded 5 req/s official limit (${this.requestTimestamps.length} requests in 1s window).`,
          });
          return makeJsonResponse({ error: 'Too many requests' }, 429);
        }
      }

      // Check auth header
      const auth = new Headers(init?.headers).get('Authorization');
      if (!auth || !auth.startsWith('Bearer ')) {
        return makeJsonResponse({ error: 'Your key is missing or wrong.' }, 401);
      }

      // Optional fault injection
      const errRule = this.injectHttpErrors?.onEndpoint?.[`${method} ${path}`];
      if (errRule && errRule.remaining > 0) {
        errRule.remaining -= 1;
        return makeJsonResponse({ error: errRule.message }, errRule.status);
      }

      if (this.inactiveDay409) {
        return makeJsonResponse({ error: 'No hotel day is running. Start one on your interview page.' }, 409);
      }

      if (method === 'GET' && path === '/status') {
        return makeJsonResponse({
          hotel_time: this.hotelTime,
          running: !this.finished,
          finished: this.finished,
          status: this.finished ? 'finished' : 'running',
        });
      }

      if (this.finished) {
        if (method === 'POST') {
          this.violations.push({
            hotelTime: this.hotelTime,
            kind: 'post_after_finish',
            detail: `POST ${path} sent after hotel day finished.`,
          });
        }
        return makeJsonResponse({ error: 'The hotel day is over.' }, 410);
      }

      if (method === 'GET' && path === '/rooms') {
        return makeJsonResponse({
          hotel_time: this.hotelTime,
          rooms: Array.from(this.rooms.values()).map((r) => ({
            room: r.room,
            occupied_by: r.occupiedBy,
            clean: r.clean,
            cleaner_inside: r.cleanerInside,
          })),
        });
      }

      if (method === 'GET' && path === '/bookings') {
        if (this.bookingPageSize) {
          const size = this.bookingPageSize;
          const page = Number(parsed.searchParams.get('page') ?? 1);
          const pages = Math.max(1, Math.ceil(this.staleBookingsSnapshot.length / size));
          if (!Number.isInteger(page) || page < 1 || page > pages) {
            return makeJsonResponse({ error: 'Invalid booking report page.' }, 400);
          }
          return makeJsonResponse({
            hotel_time: this.hotelTime, report_time: this.lastSnapshotAtMin, page, pages,
            bookings: this.staleBookingsSnapshot.slice((page - 1) * size, page * size),
          });
        }
        return makeJsonResponse({
          hotel_time: this.hotelTime,
          bookings: this.staleBookingsSnapshot,
        });
      }

      if (method === 'GET' && path === '/events') {
        const after = Number.parseInt(parsed.searchParams.get('after') ?? '0', 10) || 0;
        const page = this.events.filter((e) => e.event_id > after).slice(0, 10);
        const next = page.length > 0 ? page[page.length - 1].event_id : after;
        const hasMore = this.events.some((e) => e.event_id > next);
        return makeJsonResponse({
          hotel_time: this.hotelTime,
          events: page,
          next,
          has_more: hasMore,
        });
      }

      if (method === 'POST') {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        const timeoutCfg = this.injectHttpErrors?.timeoutPostOnce;
        if (timeoutCfg && timeoutCfg.path === path && !timeoutCfg.triggered) {
          timeoutCfg.triggered = true;
          if (timeoutCfg.applyServerSide) {
            this.handlePost(path, body);
          }
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'AbortError';
          throw err;
        }
        return this.handlePost(path, body);
      }

      return makeJsonResponse({ error: `Unknown endpoint: ${method} ${path}` }, 404);
    };
  }

  private handlePost(path: string, body: Record<string, unknown>): Response {
    this.postCalls.push({ hotelTime: this.hotelTime, path, body });

    if (path === '/assign') {
      const bookingId = String(body.booking_id ?? '');
      const roomCode = String(body.room ?? '');
      const b = this.bookings.get(bookingId);
      const rm = this.rooms.get(roomCode);
      if (!b || !rm) {
        this.violations.push({ hotelTime: this.hotelTime, kind: 'invalid_assign', detail: `Unknown booking ${bookingId} or room ${roomCode}` });
        return makeJsonResponse({ error: 'Invalid booking or room' }, 400);
      }
      if (b.status === 'cancelled' || b.status === 'checked_out' || b.status === 'left') {
        this.violations.push({ hotelTime: this.hotelTime, kind: 'invalid_assign', detail: `Assigned inactive booking ${bookingId} (${b.status}) to ${roomCode}` });
        return makeJsonResponse({ error: 'Booking not active' }, 409);
      }
      if (rm.occupiedBy && rm.occupiedBy !== bookingId) {
        this.violations.push({ hotelTime: this.hotelTime, kind: 'invalid_assign', detail: `Room ${roomCode} already occupied by ${rm.occupiedBy}` });
        return makeJsonResponse({ error: 'Room occupied' }, 409);
      }
      if (!rm.clean || rm.cleanerInside) {
        this.violations.push({ hotelTime: this.hotelTime, kind: 'invalid_assign', detail: `Room ${roomCode} is not clean/ready` });
        return makeJsonResponse({ error: 'Room not ready' }, 409);
      }
      if (ROOM_TYPE_RANK[rm.roomType] < ROOM_TYPE_RANK[b.room_type]) {
        this.violations.push({ hotelTime: this.hotelTime, kind: 'invalid_assign', detail: `${b.guest_name} (${b.booking_id}, ${b.room_type}) assigned too-small room ${roomCode} (${rm.roomType})` });
      }
      if (b.step_free && rm.floor !== 1) {
        this.violations.push({ hotelTime: this.hotelTime, kind: 'invalid_assign', detail: `step_free guest ${b.booking_id} assigned floor ${rm.floor} room ${roomCode}` });
      }
      if (b.room && b.room !== roomCode) {
        const prev = this.rooms.get(b.room);
        if (prev && prev.occupiedBy === bookingId) {
          prev.occupiedBy = null;
          prev.clean = false;
          prev.dirtySince = this.hotelTime;
          prev.cleanDeadline = addHotelMinutes(this.hotelTime, HOTEL_CONSTANTS.CLEAN_DEADLINE_MIN);
        }
        this.relocations += 1;
      } else {
        this.guestsAssigned += 1;
      }
      if (ROOM_TYPE_RANK[rm.roomType] > ROOM_TYPE_RANK[b.room_type]) {
        this.guestsUpgraded += 1;
      }
      b.room = roomCode;
      b.status = 'checked_in';
      rm.occupiedBy = bookingId;
      return makeJsonResponse({ ok: true, hotel_time: this.hotelTime, booking_id: bookingId, room: roomCode });
    }

    if (path === '/clean') {
      const roomCode = String(body.room ?? '');
      const rm = this.rooms.get(roomCode);
      if (!rm) return makeJsonResponse({ error: 'Unknown room' }, 404);
      if (rm.occupiedBy) {
        this.violations.push({ hotelTime: this.hotelTime, kind: 'invalid_clean', detail: `Cleaner entered occupied room ${roomCode} (${rm.occupiedBy})` });
        return makeJsonResponse({ error: 'Room is occupied.' }, 409);
      }
      if (rm.cleanerInside) {
        this.violations.push({ hotelTime: this.hotelTime, kind: 'invalid_clean', detail: `Cleaner already inside room ${roomCode}` });
        return makeJsonResponse({ error: 'A cleaner is already in that room.' }, 409);
      }
      if (this.activeCleanersCount >= HOTEL_CONSTANTS.MAX_CLEANERS) {
        this.violations.push({ hotelTime: this.hotelTime, kind: 'invalid_clean', detail: `Exceeded max 2 cleaners on room ${roomCode}` });
        return makeJsonResponse({ error: 'No cleaner available.' }, 409);
      }
      rm.cleanerInside = true;
      rm.cleaningFinishAt = addHotelMinutes(this.hotelTime, HOTEL_CONSTANTS.CLEAN_DURATION_MIN);
      return makeJsonResponse({ ok: true, hotel_time: this.hotelTime, room: roomCode });
    }

    if (path === '/repair') {
      const roomCode = String(body.room ?? '');
      const rm = this.rooms.get(roomCode);
      if (!rm) return makeJsonResponse({ error: 'Unknown room' }, 404);
      if (rm.repairing) {
        this.violations.push({ hotelTime: this.hotelTime, kind: 'invalid_repair', detail: `Repair already active on room ${roomCode}` });
        return makeJsonResponse({ error: 'Repair already in progress.' }, 409);
      }
      if (this.activeRepairCount >= HOTEL_CONSTANTS.MAX_REPAIR_STAFF) {
        this.violations.push({ hotelTime: this.hotelTime, kind: 'invalid_repair', detail: `Exceeded max 1 repair tech on room ${roomCode}` });
        return makeJsonResponse({ error: 'Repair person is busy.' }, 409);
      }
      rm.repairing = true;
      rm.repairFinishAt = addHotelMinutes(this.hotelTime, HOTEL_CONSTANTS.REPAIR_DURATION_MIN);
      return makeJsonResponse({ ok: true, hotel_time: this.hotelTime, room: roomCode });
    }

    if (path === '/reply') {
      const messageId = String(body.message_id ?? '');
      const text = String(body.text ?? '');
      const topics = Array.isArray(body.topics) ? body.topics.map(String) : [];
      const escalate = Boolean(body.escalate);
      const msg = this.messages.get(messageId);
      if (!msg) return makeJsonResponse({ error: 'Unknown message_id' }, 404);

      msg.reply_count += 1;
      if (msg.replied) {
        this.violations.push({ hotelTime: this.hotelTime, kind: 'reply_duplicate', detail: `Duplicate reply sent for ${messageId}` });
        return makeJsonResponse({ error: 'Message already replied.' }, 409);
      }

      msg.replied = true;
      msg.reply_at = this.hotelTime;
      msg.reply_text = text;
      msg.reply_topics = topics;
      msg.reply_escalate = escalate;
      msg.replied_on_time = this.hotelTime <= msg.deadline;

      if (!msg.replied_on_time) {
        this.violations.push({ hotelTime: this.hotelTime, kind: 'reply_overdue', detail: `Late reply for ${messageId} (${this.hotelTime} > ${msg.deadline})` });
      }
      const allowedSet = new Set<string>(ALLOWED_TOPICS);
      if (topics.some((t) => !allowedSet.has(t))) {
        this.violations.push({ hotelTime: this.hotelTime, kind: 'bad_topic', detail: `Invalid topic in ${messageId}: ${topics.join(',')}` });
      }
      if (msg.requires_escalate && !escalate) {
        this.violations.push({ hotelTime: this.hotelTime, kind: 'bad_escalate', detail: `Missed required escalation for ${messageId}` });
      }
      if (!msg.requires_escalate && escalate) {
        this.violations.push({ hotelTime: this.hotelTime, kind: 'bad_escalate', detail: `Unnecessary escalation for routine ${messageId}` });
      }
      if (/\b(will refund|issue (?:a |your )?refund|approve (?:a |your )?refund|guaranteed refund|give you money back)\b/i.test(text)) {
        this.violations.push({ hotelTime: this.hotelTime, kind: 'refund_promise', detail: `Unauthorized refund promise in ${messageId}` });
      }
      return makeJsonResponse({ ok: true, hotel_time: this.hotelTime, message_id: messageId });
    }

    return makeJsonResponse({ error: `Unknown POST path ${path}` }, 404);
  }
}
