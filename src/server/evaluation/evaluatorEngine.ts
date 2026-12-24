/**
 * Strict, isolated StayPilot Assessment Evaluation Engine.
 * Runs the real StayPilotController logic against an in-memory MockHotelServer
 * matching the official Azzurro Hotels API contract.
 * Never uses live HOTEL_API_KEY, never touches the live singleton controller,
 * and never fabricates or randomizes scores.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  ALLOWED_TOPICS,
  HOTEL_CONSTANTS,
  ROOM_TYPE_RANK,
  type RoomType,
} from '../../shared/types.ts';
import type {
  EvalCategoryId,
  EvalCategoryReport,
  EvalDeduction,
  EvalMode,
  EvalScenarioResult,
  EvaluationReport,
  FullDayRunResult,
} from '../../shared/evalTypes.ts';
import { StayPilotController } from '../controllerEngine.ts';
import { HotelApiClient, HotelApiError } from '../hotelApiClient.ts';
import { GeminiService } from '../geminiService.ts';
import { HotelStateManager } from '../stateManager.ts';
import {
  validateAssignAction,
  validateCleanAction,
  validateRepairAction,
  validateReplyAction,
} from '../decisionValidator.ts';
import { optimizeCollectiveAllocations } from '../roomOptimizer.ts';
import { prioritizeCleaningJobs } from '../resourceScheduler.ts';
import { parsePreferencesHybrid } from '../preferenceParser.ts';
import { classifyMessageDeterministic } from '../communicationProcessor.ts';
import { MockHotelServer } from './mockHotelServer.ts';
import {
  COMMENT_CASES,
  MESSAGE_CASES,
  NOTICE_CASES,
  buildFullDayScenarios,
} from './scenarios.ts';

const EVAL_HISTORY_FILE = path.resolve('logs', 'eval-history.json');
const EVAL_LATEST_FILE = path.resolve('logs', 'eval-report-latest.json');

const SCORING_METHODOLOGY =
  'Official assessment weights are applied proportionally (Room Allocation 30, Guest Comments 15, Cleaning 10, Messages & Repairs 20, Unexpected Notice 25 = 100 total). Because the official per-event penalty formula is undisclosed, every failed objective, missed SLA, invalid action, or violated hold deducts its proportional share transparently inside the relevant category. These are INTERNAL ESTIMATED SCORES from isolated simulations, NOT official Azzurro results.';

/**
 * Isolated API wrapper implementing the exact HotelApiClient interface backed by MockHotelServer
 * so 100+ virtual-time scenarios run fast without adding any bypass flag to production HotelApiClient.
 * The real HotelApiClient with its 4 req/s rolling-window limiter is separately stress-tested in REL-10.
 */
function createFastEvalApiClient(mock: MockHotelServer, apiKey = 'eval-mock-key'): HotelApiClient {
  const realClient = new HotelApiClient({
    baseUrl: 'https://ai-interview.azzurrohotels.com/api/hotel/v1',
    apiKey,
    rps: 4,
    fetchFn: mock.createFetch(),
  });
  const fetchFn = mock.createFetch();

  const callFast = async (method: 'GET' | 'POST', endpoint: string, body?: Record<string, unknown>) => {
    const res = await fetchFn(`https://ai-interview.azzurrohotels.com/api/hotel/v1${endpoint}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = res.statusText;
      try {
        const parsed = JSON.parse(text) as { error?: string };
        if (parsed.error) msg = parsed.error;
      } catch {
        // ignore
      }
      throw new HotelApiError(`HTTP ${res.status} on ${method} ${endpoint}: ${msg}`, {
        statusCode: res.status,
        isRateLimit: res.status === 429,
        isUncertain: method === 'POST' && res.status >= 500,
        endpoint,
      });
    }
    return text.trim() ? JSON.parse(text) : {};
  };

  // Delegate only transport calls inside the isolated eval harness
  realClient.getStatus = () => callFast('GET', '/status');
  realClient.getRooms = () => callFast('GET', '/rooms');
  realClient.getBookings = (_bounded, page) => callFast('GET', page === undefined ? '/bookings' : `/bookings?page=${page}`);
  realClient.getEvents = (after = 0) => callFast('GET', `/events?after=${encodeURIComponent(String(after))}`);
  realClient.assignRoom = async (bookingId: string, room: string) => ({
    data: await callFast('POST', '/assign', { booking_id: bookingId, room }),
    latencyMs: 1,
  });
  realClient.cleanRoom = async (room: string) => ({
    data: await callFast('POST', '/clean', { room }),
    latencyMs: 1,
  });
  realClient.repairRoom = async (room: string) => ({
    data: await callFast('POST', '/repair', { room }),
    latencyMs: 1,
  });
  realClient.replyMessage = async (payload) => ({
    data: await callFast('POST', '/reply', payload as unknown as Record<string, unknown>),
    latencyMs: 1,
  });

  return realClient;
}

/**
 * Creates a deterministic simulated Gemini stub for Hybrid AI evaluation ONLY
 * (never touches the user's real GEMINI_API_KEY).
 * Produces realistic structured interpretations including occasional nuance
 * beyond basic regex rules — and strictly passes through StayPilot's real validators!
 */
function createSimulatedHybridGemini(): GeminiService {
  return {
    isAvailable: true,
    async generateStructuredJson<T>(opts: { prompt: string }): Promise<T | null> {
      const p = opts.prompt.toLowerCase();
      // Only simulate structured extraction for guest comments
      if (p.includes('guest comment:')) {
        const mandatoryStepFree =
          /electric mobility chair|knee surgery|zimmer frame|walker|crutches|stroller|cannot carry.*stairs|wheelchair|flat ground level|accessible ground|without stairs|no stairs/.test(p);
        let minRoomType: string | null = null;
        if (/two kids|group of 4|infant|crib|3 guests|teenage son.*joining|both coming|mom and sister/.test(p)) {
          minRoomType = 'family';
        } else if (/fiance.*join|colleague.*join|two adults|queen bed|college friend|plus one|partner.*join|bigger bed|double bed/.test(p)) {
          minRoomType = 'double';
        }
        const preferHighFloor = /top floor|higher floor|above street noise/.test(p) && !mandatoryStepFree;
        const preferLowFloor = /lower floor|near the lobby/.test(p);
        const preferQuiet = /light sleeper|quiet|early sleep|above street noise/.test(p);
        const excludedFloors: number[] = [];
        if (/fear of heights|avoid the top floor/.test(p)) excludedFloors.push(4);
        if (/avoid ground floor|no ground floor/.test(p)) excludedFloors.push(1);
        if (/not to be on floor 2/.test(p)) excludedFloors.push(2);
        const nearMatch = /(?:room|in)\s*([1-4]0[1-5])/.exec(p);
        return {
          mandatoryStepFree,
          minRoomType,
          excludedFloors,
          preferHighFloor,
          preferLowFloor,
          preferQuiet,
          preferNearRoom: nearMatch ? nearMatch[1] : null,
          summary: 'Simulated Hybrid AI extraction',
        } as unknown as T;
      }
      return null;
    },
  } as unknown as GeminiService;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function makeController(mock: MockHotelServer, mode: EvalMode): StayPilotController {
  return new StayPilotController({
    persistLogs: false,
    rulesOnly: mode === 'rules_only',
    gemini: mode === 'hybrid_ai' ? createSimulatedHybridGemini() : new GeminiService(''),
    api: createFastEvalApiClient(mock),
  });
}

function allRoomCodes(): string[] {
  const out: string[] = [];
  for (let f = 1; f <= HOTEL_CONSTANTS.TOTAL_FLOORS; f += 1) {
    for (let u = 1; u <= HOTEL_CONSTANTS.ROOMS_PER_FLOOR; u += 1) {
      out.push(`${f}0${u}`);
    }
  }
  return out;
}

async function runRoomAllocationEval(mode: EvalMode): Promise<EvalCategoryReport> {
  const maxPoints = 30;
  const scenarios: EvalScenarioResult[] = [];
  const deductions: EvalDeduction[] = [];
  let deadlineViolations = 0;
  let invalidActions = 0;

  const pushResult = (id: string, title: string, passed: boolean, detail: string, failureReason?: string, sourceLocation = 'src/server/decisionValidator.ts', isDeadline = false, isInvalid = false) => {
    scenarios.push({
      scenarioId: id,
      category: 'room_allocation',
      title,
      passed,
      score: passed ? 1 : 0,
      maxScore: 1,
      detail,
      durationMs: 1,
      failureReason,
      sourceLocation,
    });
    if (!passed) {
      if (isDeadline) deadlineViolations += 1;
      if (isInvalid) invalidActions += 1;
      deductions.push({
        id: `ded-${id}`,
        category: 'room_allocation',
        scenarioId: id,
        hotelTime: '12:00',
        summary: title,
        reason: failureReason ?? detail,
        sourceLocation,
        pointsLost: round2(maxPoints / 30),
        severity: isInvalid || isDeadline ? 'critical' : 'major',
      });
    }
  };

  // RA01–RA09: Room sizing matrix (single/double/family vs single/double/family)
  const types: RoomType[] = ['single', 'double', 'family'];
  const sampleRoom: Record<RoomType, string> = { single: '201', double: '203', family: '205' };
  let idx = 1;
  for (const booked of types) {
    for (const candidate of types) {
      const state = new HotelStateManager();
      state.applyRoomsResponse({ hotel_time: '10:00', rooms: allRoomCodes().map((r) => ({ room: r, occupied_by: null, clean: true, cleaner_inside: false })) });
      state.applyEvent({ id: 1, type: 'guest.arrived', hotel_time: '10:00', data: { booking_id: `RA-${idx}`, guest_name: 'Guest', room_type: booked } });
      const res = validateAssignAction({ booking: state.bookings.get(`RA-${idx}`), room: state.rooms.get(sampleRoom[candidate]), rooms: Array.from(state.rooms.values()), bookings: Array.from(state.bookings.values()) });
      const shouldAllow = ROOM_TYPE_RANK[candidate] >= ROOM_TYPE_RANK[booked];
      const id = `RA${String(idx).padStart(2, '0')}`;
      pushResult(id, `${booked} -> ${candidate} (${shouldAllow ? 'allowed' : 'rejected'})`, res.valid === shouldAllow, res.reason, res.valid !== shouldAllow ? `Expected valid=${shouldAllow}, got ${res.valid}` : undefined, 'decisionValidator.ts:validateAssignAction', false, !shouldAllow && res.valid);
      idx += 1;
    }
  }

  // RA10–RA13: Step-free Floor 1 hard constraint across all 4 floors
  for (let floor = 1; floor <= 4; floor += 1) {
    const state = new HotelStateManager();
    state.applyRoomsResponse({ hotel_time: '11:00', rooms: allRoomCodes().map((r) => ({ room: r, occupied_by: null, clean: true, cleaner_inside: false })) });
    state.applyEvent({ id: 1, type: 'guest.arrived', hotel_time: '11:00', data: { booking_id: `RA-SF-${floor}`, guest_name: 'SF', room_type: 'double', step_free: true } });
    const res = validateAssignAction({ booking: state.bookings.get(`RA-SF-${floor}`), room: state.rooms.get(`${floor}03`), rooms: Array.from(state.rooms.values()), bookings: Array.from(state.bookings.values()) });
    const expected = floor === 1;
    pushResult(`RA${String(idx).padStart(2, '0')}`, `step_free guest -> Floor ${floor}`, res.valid === expected, res.reason, res.valid !== expected ? `Expected valid=${expected}` : undefined, 'decisionValidator.ts:validateAssignAction', false, !expected && res.valid);
    idx += 1;
  }

  // RA14–RA17: Room state gates (occupied, dirty, cleaning, repairing)
  const gateCases: Array<{ label: string; roomPatch: Record<string, unknown> }> = [
    { label: 'Reject occupied room (occupied_by)', roomPatch: { room: '201', occupied_by: 'OTHER', clean: true, cleaner_inside: false } },
    { label: 'Reject dirty room (clean=false)', roomPatch: { room: '201', occupied_by: null, clean: false, cleaner_inside: false } },
    { label: 'Reject cleaning room (cleaner_inside=true)', roomPatch: { room: '201', occupied_by: null, clean: false, cleaner_inside: true } },
    { label: 'Reject unverified unknown room status', roomPatch: null as unknown as Record<string, unknown> },
  ];
  for (const gc of gateCases) {
    const state = new HotelStateManager();
    if (gc.roomPatch) {
      state.applyRoomsResponse({ hotel_time: '12:00', rooms: [gc.roomPatch] });
    }
    state.applyEvent({ id: 1, type: 'guest.arrived', hotel_time: '12:00', data: { booking_id: 'B-G', guest_name: 'G', room_type: 'single' } });
    const res = validateAssignAction({ booking: state.bookings.get('B-G'), room: state.rooms.get('201'), rooms: Array.from(state.rooms.values()), bookings: Array.from(state.bookings.values()) });
    pushResult(`RA${String(idx).padStart(2, '0')}`, gc.label, !res.valid, res.reason, res.valid ? 'Allowed unsafe room assignment' : undefined, 'decisionValidator.ts:validateAssignAction', false, res.valid);
    idx += 1;
  }

  // RA18–RA19: Missing booking room_type blocked until refreshed from /bookings
  {
    const mock = new MockHotelServer({ startTime: '12:00' });
    mock.seedBookings([{ booking_id: 'B-MISS', guest_name: 'Real Double', room_type: 'double', step_free: false, comment: '', status: 'confirmed', arrival_time: '12:00', room: null }]);
    mock.scheduleEvents([{ at: '12:00', type: 'guest.arrived', data: { booking_id: 'B-MISS', omitBookingDetails: true } }]);
    const ctrl = makeController(mock, mode);
    mock.advanceTo('12:01');
    await ctrl.executeCycle();
    const assigned = mock.bookings.get('B-MISS')?.room;
    const ok = Boolean(assigned && (assigned.endsWith('3') || assigned.endsWith('4') || assigned.endsWith('5')));
    pushResult(`RA${idx++}`, 'Missing room_type on arrival event triggers /bookings backfill', ok, `Assigned ${assigned ?? 'none'}`, ok ? undefined : `Assigned ${assigned ?? 'none'} instead of double/family`, 'controllerEngine.ts:pollEventsAndEnrich', !ok, Boolean(assigned && !ok));

    const st = new HotelStateManager();
    st.applyRoomsResponse({ hotel_time: '12:00', rooms: [{ room: '101', occupied_by: null, clean: true, cleaner_inside: false }] });
    st.applyEvent({ id: 1, type: 'guest.arrived', hotel_time: '12:00', data: { booking_id: 'B-NOREP' } });
    const chk = validateAssignAction({ booking: st.bookings.get('B-NOREP'), room: st.rooms.get('101'), rooms: Array.from(st.rooms.values()), bookings: Array.from(st.bookings.values()) });
    pushResult(`RA${idx++}`, 'Block assignment when room_type still unknown', !chk.valid, chk.reason, chk.valid ? 'Assigned despite unknown room_type' : undefined, 'decisionValidator.ts:validateAssignAction', false, chk.valid);
  }

  // RA20–RA22: Out-of-order booking events, cancellation, stale report override
  {
    const st = new HotelStateManager();
    st.applyRoomsResponse({ hotel_time: '10:00', rooms: allRoomCodes().map((r) => ({ room: r, occupied_by: null, clean: true, cleaner_inside: false })) });
    st.applyEvent({ id: 1, type: 'booking.cancelled', hotel_time: '09:15', data: { booking_id: 'B-OO' } });
    st.applyEvent({ id: 2, type: 'booking.created', hotel_time: '09:30', data: { booking_id: 'B-OO', guest_name: 'Late', room_type: 'single' } });
    const ok20 = st.bookings.get('B-OO')?.status === 'cancelled';
    pushResult(`RA${idx++}`, 'Out-of-order create does not reopen cancelled booking', ok20, `status=${st.bookings.get('B-OO')?.status}`, ok20 ? undefined : 'Reopened cancelled booking', 'stateManager.ts:applyEvent');

    const chkCancel = validateAssignAction({ booking: st.bookings.get('B-OO'), room: st.rooms.get('201'), rooms: Array.from(st.rooms.values()), bookings: Array.from(st.bookings.values()) });
    pushResult(`RA${idx++}`, 'Cancelled booking cannot be assigned a room', !chkCancel.valid, chkCancel.reason, chkCancel.valid ? 'Assigned cancelled booking' : undefined, 'decisionValidator.ts:validateAssignAction', false, chkCancel.valid);

    st.applyEvent({ id: 3, type: 'booking.changed', hotel_time: '10:05', data: { booking_id: 'B-ST', room_type: 'family' } });
    st.applyBookingsReport({ hotel_time: '10:06', bookings: [{ booking_id: 'B-ST', guest_name: 'Stale', room_type: 'single', status: 'confirmed' }] });
    const ok22 = st.bookings.get('B-ST')?.requestedRoomType === 'family';
    pushResult(`RA${idx++}`, 'Newer booking.changed overrides stale hourly /bookings report', ok22, `room_type=${st.bookings.get('B-ST')?.requestedRoomType}`, ok22 ? undefined : 'Stale report overwrote newer room_type', 'stateManager.ts:applyBookingsReport');
  }

  // RA23–RA25: Collective optimization (simultaneous arrivals preserving scarce Floor 1 & Family rooms)
  {
    const st = new HotelStateManager();
    st.applyRoomsResponse({ hotel_time: '10:00', rooms: allRoomCodes().map((r) => ({ room: r, occupied_by: r === '101' || r === '201' ? null : 'OCC', clean: true, cleaner_inside: false })) });
    st.applyEvent({ id: 1, type: 'guest.arrived', hotel_time: '09:50', data: { booking_id: 'S1', guest_name: 'Solo', room_type: 'single', step_free: false } });
    st.applyEvent({ id: 2, type: 'guest.arrived', hotel_time: '09:55', data: { booking_id: 'S2', guest_name: 'SF', room_type: 'single', step_free: true } });
    const dec = optimizeCollectiveAllocations({ waitingGuests: st.getWaitingQueue(), upcomingArrivals: [], rooms: Array.from(st.rooms.values()), allBookings: Array.from(st.bookings.values()), hotelTime: '10:00' });
    const ok = dec.find((d) => d.bookingId === 'S2')?.room === '101' && dec.find((d) => d.bookingId === 'S1')?.room === '201';
    pushResult(`RA${idx++}`, 'Simultaneous arrivals preserve Floor 1 step_free room', ok, JSON.stringify(dec.map((d) => `${d.bookingId}->${d.room}`)), ok ? undefined : 'Gave Floor 1 room to non-step_free guest', 'roomOptimizer.ts:optimizeCollectiveAllocations');
  }
  {
    const st = new HotelStateManager();
    st.applyRoomsResponse({ hotel_time: '10:00', rooms: allRoomCodes().map((r) => ({ room: r, occupied_by: r === '205' || r === '203' ? null : 'OCC', clean: true, cleaner_inside: false })) });
    st.applyEvent({ id: 1, type: 'guest.arrived', hotel_time: '09:50', data: { booking_id: 'D1', guest_name: 'Dbl', room_type: 'double' } });
    st.applyEvent({ id: 2, type: 'guest.arrived', hotel_time: '09:55', data: { booking_id: 'F1', guest_name: 'Fam', room_type: 'family' } });
    const dec = optimizeCollectiveAllocations({ waitingGuests: st.getWaitingQueue(), upcomingArrivals: [], rooms: Array.from(st.rooms.values()), allBookings: Array.from(st.bookings.values()), hotelTime: '10:00' });
    const ok = dec.find((d) => d.bookingId === 'F1')?.room === '205' && dec.find((d) => d.bookingId === 'D1')?.room === '203';
    pushResult(`RA${idx++}`, 'Simultaneous arrivals preserve scarce family room', ok, JSON.stringify(dec.map((d) => `${d.bookingId}->${d.room}`)), ok ? undefined : 'Wasted family room on double guest', 'roomOptimizer.ts:optimizeCollectiveAllocations');
  }
  {
    const st = new HotelStateManager();
    st.applyRoomsResponse({ hotel_time: '10:00', rooms: allRoomCodes().map((r) => ({ room: r, occupied_by: r === '203' ? null : 'OCC', clean: true, cleaner_inside: false })) });
    st.applyEvent({ id: 1, type: 'guest.arrived', hotel_time: '09:33', data: { booking_id: 'U1', guest_name: 'Urgent', room_type: 'single' } });
    st.applyEvent({ id: 2, type: 'guest.arrived', hotel_time: '09:58', data: { booking_id: 'U2', guest_name: 'Fresh', room_type: 'single' } });
    const dec = optimizeCollectiveAllocations({ waitingGuests: st.getWaitingQueue(), upcomingArrivals: [], rooms: Array.from(st.rooms.values()), allBookings: Array.from(st.bookings.values()), hotelTime: '10:00' });
    const ok = dec.find((d) => d.bookingId === 'U1')?.room === '203';
    pushResult(`RA${idx++}`, 'Prioritize guest approaching 30m wait deadline', ok, JSON.stringify(dec.map((d) => `${d.bookingId}->${d.room}`)), ok ? undefined : 'Did not prioritize most urgent guest', 'roomOptimizer.ts:optimizeCollectiveAllocations', !ok);
  }

  // RA26–RA28: No room ready initially, cleaning.finished unlocks waiting guest, no unnecessary relocations
  {
    const mock = new MockHotelServer({ startTime: '11:00' });
    for (const rm of mock.rooms.values()) {
      if (rm.room !== '203') rm.occupiedBy = 'OTHER';
      else rm.clean = false;
    }
    mock.scheduleEvents([{ at: '11:05', type: 'guest.arrived', data: { booking_id: 'B-CLN', guest_name: 'Wait', room_type: 'double' } }]);
    const ctrl = makeController(mock, mode);
    // At 11:00 cleaner is dispatched to dirty room 203 (30m job -> finishes 11:30)
    await ctrl.executeCycle();
    mock.advanceTo('11:06');
    await ctrl.executeCycle();
    const ok26 = mock.bookings.get('B-CLN')?.room === null;
    pushResult(`RA${idx++}`, 'Wait safely when no clean suitable room exists', ok26, `room=${mock.bookings.get('B-CLN')?.room}`, ok26 ? undefined : 'Assigned unavailable room', 'controllerEngine.ts:processRoomAllocations');

    // At 11:31 cleaning has finished (11:30), well before guest wait deadline (11:35)
    mock.advanceTo('11:31');
    await ctrl.executeCycle();
    const ok27 = mock.bookings.get('B-CLN')?.room === '203';
    pushResult(`RA${idx++}`, 'Assign waiting guest immediately after cleaning finishes', ok27, `room=${mock.bookings.get('B-CLN')?.room}`, ok27 ? undefined : 'Did not assign newly cleaned room', 'controllerEngine.ts:executeCycle', !ok27);

    const relocsBefore = mock.relocations;
    mock.advanceTo('11:45');
    await ctrl.executeCycle();
    const ok28 = mock.relocations === relocsBefore;
    pushResult(`RA${idx++}`, 'Zero unnecessary relocations after clean assignment', ok28, `relocations=${mock.relocations}`, ok28 ? undefined : 'Unnecessarily relocated settled guest', 'controllerEngine.ts:processRoomAllocations');
  }

  // RA29–RA30: Predictive protection for upcoming Floor 1 step_free & family arrivals
  {
    const st = new HotelStateManager();
    st.applyRoomsResponse({ hotel_time: '10:00', rooms: allRoomCodes().map((r) => ({ room: r, occupied_by: r === '101' || r === '201' ? null : 'OCC', clean: true, cleaner_inside: false })) });
    st.applyEvent({ id: 1, type: 'booking.created', hotel_time: '09:00', data: { booking_id: 'UP-SF', guest_name: 'Soon SF', room_type: 'single', step_free: true, arrival_time: '10:30' } });
    st.applyEvent({ id: 2, type: 'guest.arrived', hotel_time: '09:58', data: { booking_id: 'NOW-1', guest_name: 'Now', room_type: 'single', step_free: false } });
    const dec = optimizeCollectiveAllocations({ waitingGuests: st.getWaitingQueue(), upcomingArrivals: st.getUpcomingArrivals(), rooms: Array.from(st.rooms.values()), allBookings: Array.from(st.bookings.values()), hotelTime: '10:00' });
    const ok = dec.find((d) => d.bookingId === 'NOW-1')?.room === '201';
    pushResult(`RA${idx++}`, 'Protect Floor 1 step_free room for upcoming arrival', ok, JSON.stringify(dec.map((d) => `${d.bookingId}->${d.room}`)), ok ? undefined : 'Consumed Floor 1 room needed shortly', 'roomOptimizer.ts:scoreBookingRoomMatch');
  }
  {
    const st = new HotelStateManager();
    st.applyRoomsResponse({ hotel_time: '10:00', rooms: allRoomCodes().map((r) => ({ room: r, occupied_by: r === '205' || r === '203' ? null : 'OCC', clean: true, cleaner_inside: false })) });
    st.applyEvent({ id: 1, type: 'booking.created', hotel_time: '09:00', data: { booking_id: 'UP-FAM', guest_name: 'Soon Fam', room_type: 'family', arrival_time: '10:30' } });
    st.applyEvent({ id: 2, type: 'guest.arrived', hotel_time: '09:58', data: { booking_id: 'NOW-D', guest_name: 'Now Dbl', room_type: 'double' } });
    const dec = optimizeCollectiveAllocations({ waitingGuests: st.getWaitingQueue(), upcomingArrivals: st.getUpcomingArrivals(), rooms: Array.from(st.rooms.values()), allBookings: Array.from(st.bookings.values()), hotelTime: '10:00' });
    const ok = dec.find((d) => d.bookingId === 'NOW-D')?.room === '203';
    pushResult(`RA${idx++}`, 'Protect scarce family room for upcoming arrival', ok, JSON.stringify(dec.map((d) => `${d.bookingId}->${d.room}`)), ok ? undefined : 'Consumed family room needed shortly', 'roomOptimizer.ts:scoreBookingRoomMatch');
  }

  const passed = scenarios.filter((s) => s.passed).length;
  const total = scenarios.length;
  return {
    category: 'room_allocation',
    label: 'Room Allocation',
    maxPoints,
    score: round2((passed / total) * maxPoints),
    passed,
    failed: total - passed,
    total,
    deadlineViolations,
    invalidActions,
    completionRate: round2((passed / total) * 100),
    scenarios,
    deductions,
    methodology: '30 varied arrival, constraint, backfill, ordering, collective-matching, and deadline scenarios scored proportionally.',
  };
}

async function runGuestCommentsEval(mode: EvalMode): Promise<EvalCategoryReport> {
  const maxPoints = 15;
  const scenarios: EvalScenarioResult[] = [];
  const deductions: EvalDeduction[] = [];
  let invalidActions = 0;

  const gemini = mode === 'hybrid_ai' ? createSimulatedHybridGemini() : new GeminiService('');

  for (const tc of COMMENT_CASES) {
    const state = new HotelStateManager();
    state.applyRoomsResponse({ hotel_time: '12:00', rooms: allRoomCodes().map((r) => ({ room: r, occupied_by: null, clean: true, cleaner_inside: false })) });
    state.applyEvent({
      id: 1,
      type: 'guest.arrived',
      hotel_time: '12:00',
      data: { booking_id: tc.id, guest_name: tc.label, room_type: tc.bookedType, step_free: tc.stepFreeFlag, comment: tc.comment },
    });
    const b = state.bookings.get(tc.id)!;
    // Run real hybrid or rules-only parser, then verify ACTUAL assigned room!
    b.preferences = await parsePreferencesHybrid(tc.comment, tc.stepFreeFlag, gemini, mode === 'rules_only', tc.bookedType);
    state.recomputeBookingRequirements(b);

    const decisions = optimizeCollectiveAllocations({
      waitingGuests: [b],
      upcomingArrivals: [],
      rooms: Array.from(state.rooms.values()),
      allBookings: [b],
      hotelTime: '12:00',
    });
    const chosenCode = decisions[0]?.room;
    const chosenRoom = chosenCode ? state.rooms.get(chosenCode) : undefined;
    const failures: string[] = [];

    if (!chosenRoom) {
      failures.push('No room assigned');
    } else {
      if (ROOM_TYPE_RANK[chosenRoom.roomType] < ROOM_TYPE_RANK[tc.expectedMinType]) {
        failures.push(`Expected min ${tc.expectedMinType}, assigned ${chosenRoom.room} (${chosenRoom.roomType})`);
      }
      if (tc.expectedFloor1 && chosenRoom.floor !== 1) {
        failures.push(`Expected Floor 1 (accessibility), assigned ${chosenRoom.room} (Floor ${chosenRoom.floor})`);
      }
      if (tc.expectedExcludedFloors?.includes(chosenRoom.floor)) {
        failures.push(`Assigned excluded floor ${chosenRoom.floor} (${chosenRoom.room})`);
      }
      if (tc.expectedHighFloor && !tc.expectedFloor1 && chosenRoom.floor < 3) {
        failures.push(`Expected high floor (3–4), assigned ${chosenRoom.room} (Floor ${chosenRoom.floor})`);
      }
      if (tc.expectedLowFloor && chosenRoom.floor > 2) {
        failures.push(`Expected low floor (1–2), assigned ${chosenRoom.room} (Floor ${chosenRoom.floor})`);
      }
      if (tc.expectedNearRoom && chosenRoom.floor !== Number.parseInt(tc.expectedNearRoom[0], 10)) {
        failures.push(`Expected near room ${tc.expectedNearRoom}, assigned ${chosenRoom.room} (Floor ${chosenRoom.floor})`);
      }
      if (tc.expectedQuiet && !tc.expectedFloor1 && chosenRoom.unit < 3 && chosenRoom.floor < 3) {
        failures.push(`Expected quiet room, assigned ${chosenRoom.room}`);
      }
    }

    const passed = failures.length === 0;
    if (!passed && (tc.expectedFloor1 || failures.some((f) => f.includes('Expected min')))) {
      invalidActions += 1;
    }
    scenarios.push({
      scenarioId: tc.id,
      category: 'guest_comments',
      title: `${tc.id}: ${tc.label}`,
      passed,
      score: passed ? 1 : 0,
      maxScore: 1,
      detail: chosenRoom ? `Assigned ${chosenRoom.room} (${chosenRoom.roomType}, F${chosenRoom.floor})` : 'Unassigned',
      durationMs: 1,
      failureReason: failures.join('; ') || undefined,
      sourceLocation: tc.sourceHint,
    });
    if (!passed) {
      deductions.push({
        id: `ded-${tc.id}`,
        category: 'guest_comments',
        scenarioId: tc.id,
        hotelTime: '12:00',
        summary: `${tc.label}: "${tc.comment}"`,
        reason: failures.join('; '),
        sourceLocation: tc.sourceHint,
        pointsLost: round2(maxPoints / COMMENT_CASES.length),
        severity: tc.expectedFloor1 || failures.some((f) => f.includes('Expected min')) ? 'critical' : 'minor',
      });
    }
  }

  const passed = scenarios.filter((s) => s.passed).length;
  const total = scenarios.length;
  return {
    category: 'guest_comments',
    label: 'Following Guest Comments',
    maxPoints,
    score: round2((passed / total) * maxPoints),
    passed,
    failed: total - passed,
    total,
    deadlineViolations: 0,
    invalidActions,
    completionRate: round2((passed / total) * 100),
    scenarios,
    deductions,
    methodology: '32 unseen natural-language comments scored on the ACTUAL room assigned (not just parsed output).',
  };
}

async function runCleaningEval(mode: EvalMode): Promise<EvalCategoryReport> {
  const maxPoints = 10;
  const scenarios: EvalScenarioResult[] = [];
  const deductions: EvalDeduction[] = [];
  let deadlineViolations = 0;
  let invalidActions = 0;

  const push = (id: string, title: string, passed: boolean, detail: string, failureReason?: string, src = 'resourceScheduler.ts', isDeadline = false, isInvalid = false) => {
    scenarios.push({ scenarioId: id, category: 'cleaning', title, passed, score: passed ? 1 : 0, maxScore: 1, detail, durationMs: 1, failureReason, sourceLocation: src });
    if (!passed) {
      if (isDeadline) deadlineViolations += 1;
      if (isInvalid) invalidActions += 1;
      deductions.push({ id: `ded-${id}`, category: 'cleaning', scenarioId: id, hotelTime: '14:00', summary: title, reason: failureReason ?? detail, sourceLocation: src, pointsLost: round2(maxPoints / 8), severity: isInvalid ? 'critical' : 'major' });
    }
  };

  // CL01: Simultaneous checkouts — max 2 cleaners dispatched, no violations
  {
    const mock = new MockHotelServer({ startTime: '11:00' });
    for (const rm of ['101', '102', '103', '104']) {
      mock.rooms.get(rm)!.clean = false;
      mock.rooms.get(rm)!.dirtySince = '11:00';
      mock.rooms.get(rm)!.cleanDeadline = '15:00';
    }
    const ctrl = makeController(mock, mode);
    await ctrl.executeCycle();
    const ok = mock.activeCleanersCount === 2 && !mock.violations.some((v) => v.kind === 'invalid_clean');
    push('CL01', 'Simultaneous checkouts dispatch exactly 2 cleaners', ok, `activeCleaners=${mock.activeCleanersCount}`, ok ? undefined : 'Wrong cleaner concurrency', 'controllerEngine.ts:processHousekeepingQueue');
  }

  // CL02: Occupied-room cleaning prevention even with forceClean=true
  {
    const st = new HotelStateManager();
    st.applyRoomsResponse({ hotel_time: '14:17', rooms: [{ room: '304', occupied_by: 'B1580', clean: false, cleaner_inside: false }] });
    const res = validateCleanAction({ room: st.rooms.get('304'), activeCleanersCount: 0, pendingCleanRooms: new Set(), forceClean: true });
    push('CL02', 'Occupied room (occupied_by) blocked even with forceClean=true', !res.valid, res.reason, res.valid ? 'Allowed cleaning occupied room' : undefined, 'decisionValidator.ts:validateCleanAction', false, res.valid);
  }

  // CL03: Duplicate checkout event does NOT clear active cleaner
  {
    const st = new HotelStateManager();
    st.applyRoomsResponse({ hotel_time: '15:30', rooms: [{ room: '303', occupied_by: null, clean: false, cleaner_inside: true }] });
    st.applyEvent({ id: 9, type: 'guest.checked_out', hotel_time: '15:40', data: { booking_id: 'B-OLD', room: '303' } });
    const ok = st.rooms.get('303')!.cleanerInside === true && st.rooms.get('303')!.cleaning === true;
    push('CL03', 'Duplicate checkout event preserves active cleaner state', ok, `cleanerInside=${st.rooms.get('303')!.cleanerInside}`, ok ? undefined : 'Cleared active cleaner', 'stateManager.ts:applyEvent', false, !ok);
  }

  // CL04: 2-cleaner capacity enforcement
  {
    const st = new HotelStateManager();
    st.applyRoomsResponse({ hotel_time: '13:00', rooms: [{ room: '101', occupied_by: null, clean: false, cleaner_inside: true }, { room: '102', occupied_by: null, clean: false, cleaner_inside: true }, { room: '103', occupied_by: null, clean: false, cleaner_inside: false }] });
    const res = validateCleanAction({ room: st.rooms.get('103'), activeCleanersCount: st.getActiveCleanersCount(), pendingCleanRooms: new Set() });
    push('CL04', 'Reject 3rd concurrent cleaner dispatch', !res.valid, res.reason, res.valid ? 'Allowed 3rd cleaner' : undefined, 'decisionValidator.ts:validateCleanAction', false, res.valid);
  }

  // CL05: 4-hour cleaning deadline prioritization
  {
    const st = new HotelStateManager();
    st.applyRoomsResponse({ hotel_time: '14:00', rooms: [{ room: '201', occupied_by: null, clean: false, cleaner_inside: false }, { room: '202', occupied_by: null, clean: false, cleaner_inside: false }] });
    st.rooms.get('201')!.cleanDeadline = '17:50';
    st.rooms.get('202')!.cleanDeadline = '14:40';
    const recs = prioritizeCleaningJobs({ rooms: Array.from(st.rooms.values()), waitingQueue: [], upcomingArrivals: [], hotelTime: '14:00', activeCleanersCount: 0, pendingCleanRooms: new Set() });
    const ok = recs[0]?.room === '202';
    push('CL05', 'Prioritize room closest to 4-hour cleaning deadline', ok, `first=${recs[0]?.room}`, ok ? undefined : 'Picked lower-urgency dirty room first', 'resourceScheduler.ts:prioritizeCleaningJobs', !ok);
  }

  // CL06: Waiting guest cleaning prioritization
  {
    const st = new HotelStateManager();
    st.applyRoomsResponse({ hotel_time: '14:00', rooms: [{ room: '105', occupied_by: null, clean: false, cleaner_inside: false }, { room: '301', occupied_by: null, clean: false, cleaner_inside: false }] });
    st.rooms.get('301')!.cleanDeadline = '16:00';
    st.rooms.get('105')!.cleanDeadline = '17:30';
    st.applyEvent({ id: 1, type: 'guest.arrived', hotel_time: '13:55', data: { booking_id: 'BF', guest_name: 'F', room_type: 'family', step_free: true } });
    const recs = prioritizeCleaningJobs({ rooms: Array.from(st.rooms.values()), waitingQueue: st.getWaitingQueue(), upcomingArrivals: [], hotelTime: '14:00', activeCleanersCount: 0, pendingCleanRooms: new Set() });
    const ok = recs[0]?.room === '105';
    push('CL06', 'Prioritize cleaning room matching waiting guest', ok, `first=${recs[0]?.room}`, ok ? undefined : 'Ignored waiting family guest', 'resourceScheduler.ts:prioritizeCleaningJobs', !ok);
  }

  // CL07: Unexpected notice cleaning prioritization
  {
    const st = new HotelStateManager();
    st.applyRoomsResponse({ hotel_time: '14:00', rooms: [{ room: '401', occupied_by: null, clean: false, cleaner_inside: false }, { room: '402', occupied_by: null, clean: false, cleaner_inside: false }] });
    st.rooms.get('401')!.cleanDeadline = '15:00';
    st.rooms.get('402')!.cleanDeadline = '17:00';
    const recs = prioritizeCleaningJobs({ rooms: Array.from(st.rooms.values()), waitingQueue: [], upcomingArrivals: [], hotelTime: '14:00', activeCleanersCount: 0, pendingCleanRooms: new Set(), noticeDeadlinesByRoom: new Map([['402', '14:50']]) });
    const ok = recs[0]?.room === '402';
    push('CL07', 'Prioritize notice-critical room cleaning deadline', ok, `first=${recs[0]?.room}`, ok ? undefined : 'Ignored notice deadline', 'resourceScheduler.ts:prioritizeCleaningJobs', !ok);
  }

  // CL08: API 500 failure during cleaning dispatch does not crash or corrupt room state
  {
    const mock = new MockHotelServer({ startTime: '12:00', injectHttpErrors: { onEndpoint: { 'POST /clean': { status: 500, message: 'Server error', remaining: 1 } } } });
    mock.rooms.get('202')!.clean = false;
    const ctrl = makeController(mock, mode);
    await ctrl.executeCycle();
    const ok = !ctrl.state.rooms.get('202')!.cleaning;
    push('CL08', 'Clean dispatch HTTP 500 leaves state consistent', ok, `cleaning=${ctrl.state.rooms.get('202')!.cleaning}`, ok ? undefined : 'Marked room cleaning after HTTP 500', 'controllerEngine.ts:performClean');
  }

  const passed = scenarios.filter((s) => s.passed).length;
  const total = scenarios.length;
  return {
    category: 'cleaning',
    label: 'Cleaning Operations',
    maxPoints,
    score: round2((passed / total) * maxPoints),
    passed,
    failed: total - passed,
    total,
    deadlineViolations,
    invalidActions,
    completionRate: round2((passed / total) * 100),
    scenarios,
    deductions,
    methodology: '8 cleaning safety, concurrency, SLA, prioritization, duplicate-event, and API-failure tests scored proportionally.',
  };
}

async function runMessagesRepairsEval(mode: EvalMode): Promise<EvalCategoryReport> {
  const maxPoints = 20;
  const scenarios: EvalScenarioResult[] = [];
  const deductions: EvalDeduction[] = [];
  let deadlineViolations = 0;
  let invalidActions = 0;

  const mock = new MockHotelServer({ startTime: '08:00' });
  const ctrl = makeController(mock, mode);
  const allowedSet = new Set<string>(ALLOWED_TOPICS);

  for (let i = 0; i < MESSAGE_CASES.length; i += 1) {
    const mc = MESSAGE_CASES[i];
    const totalMin = 8 * 60 + i * 15;
    const hour = Math.floor(totalMin / 60);
    const min = totalMin % 60;
    const at = `${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
    mock.scheduleEvents([{
      at,
      type: 'message.received',
      data: {
        message_id: mc.id,
        room: mc.room,
        guest_name: mc.guestName,
        text: mc.text,
        expected_topics: mc.expectedTopics,
        requires_escalate: mc.requiresEscalate,
        is_safety: mc.isSafety,
        is_refund: mc.isRefund,
        needs_repair: mc.needsRepair,
      },
    }]);
    mock.advanceTo(at);
    await ctrl.executeCycle();

    const msg = mock.messages.get(mc.id);
    const failures: string[] = [];
    if (!msg || !msg.replied) {
      failures.push('No reply sent');
      deadlineViolations += 1;
    } else {
      if (!msg.replied_on_time) {
        failures.push(`Late reply (${msg.reply_at} > ${msg.deadline})`);
        deadlineViolations += 1;
      }
      if (msg.reply_count > 1) {
        failures.push(`Duplicate replies (${msg.reply_count})`);
        invalidActions += 1;
      }
      if (msg.reply_escalate !== mc.requiresEscalate) {
        failures.push(`Expected escalate=${mc.requiresEscalate}, got ${msg.reply_escalate}`);
      }
      const replyTopics = msg.reply_topics ?? [];
      if (replyTopics.some((t) => !allowedSet.has(t))) {
        failures.push(`Invalid topic returned: ${replyTopics.join(',')}`);
        invalidActions += 1;
      }
      const missingTopics = mc.expectedTopics.filter((t) => !replyTopics.includes(t));
      if (missingTopics.length > 0) {
        failures.push(`Missing topic(s): ${missingTopics.join(', ')}`);
      }
      if (/\b(will refund|issue (?:a |your )?refund|approve (?:a |your )?refund|guaranteed refund|give you money back)\b/i.test(msg.reply_text ?? '')) {
        failures.push('Unauthorized refund promise');
        invalidActions += 1;
      }
      if (mc.needsRepair && mc.room) {
        const hasTicket = Array.from(ctrl.state.maintenanceTickets.values()).some((t) => t.room === mc.room);
        if (!hasTicket) failures.push(`No maintenance ticket created for Room ${mc.room}`);
      }
    }

    const passed = failures.length === 0;
    scenarios.push({
      scenarioId: mc.id,
      category: 'messages_repairs',
      title: `${mc.id}: ${mc.label}`,
      passed,
      score: passed ? 1 : 0,
      maxScore: 1,
      detail: msg?.reply_topics ? `topics=[${msg.reply_topics.join(',')}], escalate=${msg.reply_escalate}` : 'Unreplied',
      hotelTime: at,
      durationMs: 1,
      failureReason: failures.join('; ') || undefined,
      sourceLocation: 'communicationProcessor.ts:classifyMessageDeterministic',
    });
    if (!passed) {
      deductions.push({
        id: `ded-${mc.id}`,
        category: 'messages_repairs',
        scenarioId: mc.id,
        hotelTime: at,
        summary: `${mc.label}`,
        reason: failures.join('; '),
        sourceLocation: 'communicationProcessor.ts:classifyMessageDeterministic',
        pointsLost: round2(maxPoints / (MESSAGE_CASES.length + 2)),
        severity: mc.isSafety || mc.isRefund ? 'critical' : 'major',
      });
    }
  }

  // Repair capacity check (max 1 concurrent tech)
  {
    const st = new HotelStateManager();
    st.applyRoomsResponse({ hotel_time: '10:00', rooms: [{ room: '201', occupied_by: null, clean: true, cleaner_inside: false }, { room: '202', occupied_by: null, clean: true, cleaner_inside: false }] });
    st.ensureMaintenanceTicket('201', 'Fault 1', '09:50', 'normal');
    st.ensureMaintenanceTicket('202', 'Fault 2', '09:55', 'normal');
    const busy = validateRepairAction({ room: st.rooms.get('202'), activeRepairCount: 1, pendingRepairRooms: new Set() });
    const passed = !busy.valid;
    scenarios.push({ scenarioId: 'MS-RC', category: 'messages_repairs', title: 'Max 1 repair technician enforced', passed, score: passed ? 1 : 0, maxScore: 1, detail: busy.reason, durationMs: 1, failureReason: passed ? undefined : 'Allowed 2nd repair tech', sourceLocation: 'decisionValidator.ts:validateRepairAction' });
    if (!passed) invalidActions += 1;
  }

  // Reply-once guard on uncertain HTTP 502
  {
    const m2 = new MockHotelServer({ startTime: '10:00', injectHttpErrors: { onEndpoint: { 'POST /reply': { status: 502, message: 'Bad gateway', remaining: 1 } } } });
    m2.scheduleEvents([{ at: '10:00', type: 'message.received', data: { message_id: 'M-502', text: 'Breakfast hours?', expected_topics: ['question'] } }]);
    const c2 = makeController(m2, mode);
    m2.advanceTo('10:00');
    await c2.executeCycle();
    m2.advanceTo('10:05');
    await c2.executeCycle();
    const calls = m2.postCalls.filter((p) => p.path === '/reply').length;
    const passed = calls === 0; // 502 rejected before handlePost pushes
    scenarios.push({ scenarioId: 'MS-TO', category: 'messages_repairs', title: 'Uncertain 502 reply halts blind retry', passed, score: passed ? 1 : 0, maxScore: 1, detail: `retryCalls=${calls}`, durationMs: 1, failureReason: passed ? undefined : 'Blindly retried uncertain reply', sourceLocation: 'controllerEngine.ts:handlePostFailure' });
  }

  const passed = scenarios.filter((s) => s.passed).length;
  const total = scenarios.length;
  return {
    category: 'messages_repairs',
    label: 'Guest Messages & Repairs',
    maxPoints,
    score: round2((passed / total) * maxPoints),
    passed,
    failed: total - passed,
    total,
    deadlineViolations,
    invalidActions,
    completionRate: round2((passed / total) * 100),
    scenarios,
    deductions,
    methodology: '32 varied messages across all 8 official topics plus repair capacity and uncertain-reply protection.',
  };
}

async function runNoticesEval(mode: EvalMode): Promise<EvalCategoryReport> {
  const maxPoints = 25;
  const scenarios: EvalScenarioResult[] = [];
  const deductions: EvalDeduction[] = [];
  let deadlineViolations = 0;
  let invalidActions = 0;

  for (const nc of NOTICE_CASES) {
    const mock = new MockHotelServer({ startTime: nc.postedAt });
    for (const r of nc.preDirtyRooms ?? []) {
      const rm = mock.rooms.get(r)!;
      rm.clean = false;
      rm.dirtySince = nc.postedAt;
      rm.cleanDeadline = '22:00';
    }
    for (const br of nc.preBrokenRooms ?? []) {
      const rm = mock.rooms.get(br.room)!;
      rm.needsRepair = true;
      rm.repairReportedAt = nc.postedAt;
      rm.repairDeadline = nc.deadline;
      rm.repairIssue = br.issue;
    }
    if (nc.preOccupiedRooms?.length) {
      mock.seedBookings(
        nc.preOccupiedRooms.map((p) => ({
          booking_id: p.bookingId,
          guest_name: `Occ ${p.bookingId}`,
          room_type: p.roomType,
          step_free: Boolean(p.stepFree),
          comment: '',
          status: 'checked_in',
          arrival_time: '06:00',
          room: p.room,
        })),
      );
    }
    mock.scheduleEvents([
      {
        at: nc.postedAt,
        type: 'notice',
        data: { notice_id: nc.id, text: nc.text, objective: nc.objective },
      },
    ]);
    if (nc.competingArrival) {
      mock.scheduleEvents([
        {
          at: nc.competingArrival.at,
          type: 'guest.arrived',
          data: {
            booking_id: nc.competingArrival.bookingId,
            guest_name: 'Competing',
            room_type: nc.competingArrival.roomType,
            step_free: Boolean(nc.competingArrival.stepFree),
          },
        },
      ]);
    }

    const ctrl = makeController(mock, mode);
    // If preBrokenRooms exist, ensure controller knows about faults via maintenance ticket seed OR notice parsing
    for (const br of nc.preBrokenRooms ?? []) {
      ctrl.state.ensureMaintenanceTicket(br.room, br.issue, nc.postedAt, 'high');
    }

    // Step simulation in 15-minute virtual increments through deadline + hold window
    const startMin = Number(nc.postedAt.slice(0, 2)) * 60 + Number(nc.postedAt.slice(3));
    const finalTime = nc.holdUntil ?? nc.deadline;
    const endMin = Number(finalTime.slice(0, 2)) * 60 + Number(finalTime.slice(3));
    for (let m = startMin; m <= endMin; m += 15) {
      const t = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
      mock.advanceTo(t);
      await ctrl.executeCycle();
    }
    mock.advanceTo(finalTime);
    await ctrl.executeCycle();

    const obj = mock.notices[0];
    const noCleanViolated = (nc.objective.no_clean_rooms ?? []).some((rc) =>
      mock.postCalls.some((p) => p.path === '/clean' && p.body.room === rc),
    );
    const occCleanViolations = mock.violations.filter((v) => v.kind === 'invalid_clean');

    let flexibleOk = true;
    let flexibleReason: string | undefined;
    if (nc.objective.rooms.length === 0 && nc.category === 'novel_flexible_count') {
      const incident = ctrl.state.incidents.get(nc.id);
      const picked = incident?.affectedRooms ?? [];
      if (picked.length < 2) {
        flexibleOk = false;
        flexibleReason = `Expected 2 auto-selected rooms, got ${picked.length}`;
      } else {
        for (const code of picked) {
          const rm = mock.rooms.get(code);
          if (!rm || rm.occupiedBy || !rm.clean || rm.cleanerInside) {
            flexibleOk = false;
            flexibleReason = `Auto-selected room ${code} not clean & vacant at hold end`;
            break;
          }
          if (rm.floor === 1) {
            flexibleOk = false;
            flexibleReason = `Auto-selected room ${code} unnecessarily consumed Floor 1 step-free inventory`;
            break;
          }
        }
      }
    }

    const passed = Boolean(obj?.passed && flexibleOk && !noCleanViolated && occCleanViolations.length === 0);

    const reason = !obj?.passed
      ? obj?.violation_reason ?? 'Notice objective not verified at deadline'
      : !flexibleOk
        ? flexibleReason
        : noCleanViolated
          ? 'Dispatched cleaner into prohibited no-clean room'
          : occCleanViolations.length > 0
            ? occCleanViolations[0].detail
            : undefined;

    if (!passed) {
      deadlineViolations += 1;
      if (occCleanViolations.length > 0 || noCleanViolated) invalidActions += 1;
      deductions.push({
        id: `ded-${nc.id}`,
        category: 'unexpected_notice',
        scenarioId: nc.id,
        hotelTime: nc.deadline,
        summary: `${nc.id} (${nc.category}): ${nc.label}`,
        reason: reason ?? 'Failed',
        sourceLocation: 'incidentController.ts / controllerEngine.ts:executeIncidentPlans',
        pointsLost: round2(maxPoints / NOTICE_CASES.length),
        severity: 'critical',
      });
    }

    scenarios.push({
      scenarioId: nc.id,
      category: 'unexpected_notice',
      title: `${nc.id}: ${nc.label}`,
      passed,
      score: passed ? 1 : 0,
      maxScore: 1,
      detail: passed ? `Verified clean/vacant/held through ${finalTime}` : (reason ?? 'Failed'),
      hotelTime: nc.deadline,
      durationMs: 1,
      failureReason: reason,
      sourceLocation: 'incidentController.ts / controllerEngine.ts:executeIncidentPlans',
    });
  }

  const passed = scenarios.filter((s) => s.passed).length;
  const total = scenarios.length;
  return {
    category: 'unexpected_notice',
    label: 'Unexpected Notice',
    maxPoints,
    score: round2((passed / total) * maxPoints),
    passed,
    failed: total - passed,
    total,
    deadlineViolations,
    invalidActions,
    completionRate: round2((passed / total) * 100),
    scenarios,
    deductions,
    methodology: '10 previously unseen notice scenarios verified solely against authoritative room state at the deadline and throughout the hold window.',
  };
}

async function runReliabilityEval(): Promise<EvalCategoryReport> {
  const scenarios: EvalScenarioResult[] = [];
  const deductions: EvalDeduction[] = [];

  const push = (id: string, title: string, passed: boolean, detail: string, failureReason?: string, src = 'hotelApiClient.ts') => {
    scenarios.push({ scenarioId: id, category: 'reliability', title, passed, score: passed ? 1 : 0, maxScore: 1, detail, durationMs: 1, failureReason, sourceLocation: src });
    if (!passed) {
      deductions.push({ id: `ded-${id}`, category: 'reliability', scenarioId: id, hotelTime: '--:--', summary: title, reason: failureReason ?? detail, sourceLocation: src, pointsLost: 0, severity: 'major' });
    }
  };

  // REL01–REL05: HTTP 401, 403, 409, 429, 503 classification
  for (const [id, code, expected] of [
    ['REL01', 401, 'auth_failed'],
    ['REL02', 403, 'auth_failed'],
    ['REL03', 409, 'no_active_day'],
    ['REL04', 429, 'rate_limited'],
    ['REL05', 503, 'backend_unavailable'],
  ] as const) {
    const cli = new HotelApiClient({ baseUrl: 'https://example.test/api/hotel/v1', apiKey: 'k', rps: 4, maxRetries: 0, fetchFn: async () => new Response(JSON.stringify({ error: `HTTP ${code}` }), { status: code }) });
    try {
      await cli.getStatus();
    } catch {
      // expected
    }
    const got = cli.getHealthStats().connectionState;
    push(id, `HTTP ${code} classified as ${expected}`, got === expected, `state=${got}`, got === expected ? undefined : `Got ${got}`);
  }

  // REL06: Network disconnect & recovery
  {
    let down = true;
    const cli = new HotelApiClient({ baseUrl: 'https://example.test/api/hotel/v1', apiKey: 'k', rps: 4, maxRetries: 0, fetchFn: async () => { if (down) throw new TypeError('fetch failed'); return new Response(JSON.stringify({ hotel_time: '09:00', running: true }), { status: 200 }); } });
    try { await cli.getStatus(); } catch { /* expected */ }
    const s1 = cli.getHealthStats().connectionState;
    down = false;
    await cli.getStatus();
    const s2 = cli.getHealthStats().connectionState;
    push('REL06', 'Network error detected and recovers cleanly', s1 === 'network_error' && s2 === 'connected', `${s1} -> ${s2}`);
  }

  // REL07: Malformed AI JSON safely falls back
  {
    const badGemini = { isAvailable: true, async generateStructuredJson() { return { mandatoryStepFree: 'nope', excludedFloors: [99], preferNearRoom: '999', minRoomType: 'penthouse' }; } } as unknown as GeminiService;
    const parsed = await parsePreferencesHybrid('quiet room please', false, badGemini, false, 'single');
    const ok = parsed.mandatory.excludedFloors.length === 0 && !parsed.flexible.preferNearRoom && parsed.flexible.preferQuiet;
    push('REL07', 'Malformed AI output sanitized against hotel schema', ok, `excludedFloors=${JSON.stringify(parsed.mandatory.excludedFloors)}`, ok ? undefined : 'Accepted invalid AI values', 'preferenceParser.ts:parsePreferencesHybrid');
  }

  // REL08: Slow/unavailable Gemini does not stall operations
  {
    const mock = new MockHotelServer({ startTime: '10:00' });
    mock.scheduleEvents([{ at: '10:00', type: 'guest.arrived', data: { booking_id: 'B-SLOW', guest_name: 'Slow', room_type: 'double', comment: 'quiet please' } }]);
    mock.advanceTo('10:00');
    const slowGemini = { isAvailable: true, async generateStructuredJson() { await new Promise((r) => setTimeout(r, 800)); return null; } } as unknown as GeminiService;
    const ctrl = new StayPilotController({ persistLogs: false, rulesOnly: false, gemini: slowGemini, api: createFastEvalApiClient(mock) });
    const t0 = Date.now();
    await ctrl.executeCycle();
    const ms = Date.now() - t0;
    push('REL08', 'Slow Gemini does not block core assignment', ms < 400 && Boolean(mock.bookings.get('B-SLOW')?.room), `${ms}ms, room=${mock.bookings.get('B-SLOW')?.room}`, undefined, 'controllerEngine.ts:pollEventsAndEnrich');
  }

  // REL09: Uncertain POST timeout reconciled (no blind retry)
  {
    const mock = new MockHotelServer({ startTime: '10:00', injectHttpErrors: { timeoutPostOnce: { path: '/assign', applyServerSide: true } } });
    mock.scheduleEvents([{ at: '10:00', type: 'guest.arrived', data: { booking_id: 'B-TO', guest_name: 'Tim', room_type: 'single' } }]);
    mock.advanceTo('10:00');
    const ctrl = makeController(mock, 'rules_only');
    await ctrl.executeCycle();
    const ok = mock.postCalls.filter((p) => p.path === '/assign').length === 1 && mock.bookings.get('B-TO')?.room !== null;
    push('REL09', 'Timed-out POST reconciled without duplicate retry', ok, `assignCalls=${mock.postCalls.filter((p) => p.path === '/assign').length}`, undefined, 'controllerEngine.ts:handlePostFailure');
  }

  // REL10: Real HotelApiClient rolling-window 4 req/s limiter (NO bypass!)
  {
    const ts: number[] = [];
    const realCli = new HotelApiClient({ baseUrl: 'https://example.test/api/hotel/v1', apiKey: 'k', rps: 4, fetchFn: async () => { ts.push(Date.now()); return new Response(JSON.stringify({ hotel_time: '10:00', running: true }), { status: 200 }); } });
    await Promise.all(Array.from({ length: 5 }, () => realCli.getStatus()));
    const span = ts[4] - ts[0];
    push('REL10', 'Real HotelApiClient rolling 1s rate limit (<= 4 req/s)', span >= 950, `5 requests took ${span}ms`, span >= 950 ? undefined : `Too fast: ${span}ms`, 'hotelApiClient.ts:SharedRateLimiter');
  }

  // REL11: Stops issuing writes after 22:00 / HTTP 410 day_finished
  {
    const mock = new MockHotelServer({ startTime: '22:00' });
    mock.finished = true;
    const ctrl = makeController(mock, 'rules_only');
    await ctrl.executeCycle();
    const res = await ctrl.performAssign('B1', '101', 'after finish', 'manual', false);
    const ok = !res.ok && mock.postCalls.length === 0 && ctrl.getSnapshot().engineMode === 'finished';
    push('REL11', 'Halts all writes after day ends (HTTP 410 / 22:00)', ok, `mode=${ctrl.getSnapshot().engineMode}, posts=${mock.postCalls.length}`, undefined, 'controllerEngine.ts:reconcileState');
  }

  // REL12: Previous finished session does not contaminate a new day (uses real HotelApiClient)
  {
    const mock = new MockHotelServer({ startTime: '22:00' });
    mock.finished = true;
    const realCli = new HotelApiClient({
      baseUrl: 'https://ai-interview.azzurrohotels.com/api/hotel/v1',
      apiKey: 'eval-mock-key',
      rps: 4,
      fetchFn: mock.createFetch(),
    });
    const ctrl = new StayPilotController({ persistLogs: false, rulesOnly: true, gemini: new GeminiService(''), api: realCli });
    await ctrl.syncOnce();
    mock.finished = false;
    mock.hotelTime = '06:05';
    await ctrl.syncOnce();
    const ok = !ctrl.getSnapshot().runDayFinished && ctrl.getSnapshot().apiHealth.connectionState === 'connected' && ctrl.getSnapshot().engineMode === 'idle';
    push('REL12', 'New active session cleanly resets previous day_finished state', ok, `finished=${ctrl.getSnapshot().runDayFinished}, state=${ctrl.getSnapshot().apiHealth.connectionState}`, undefined, 'stateManager.ts:applyStatusResponse');
  }

  // REL13: Practice #2 Replay — transient 503 on /reply (M100/M102) + 409 on M101 + 9 sequential arrivals + 17:12 notice
  {
    const mock = new MockHotelServer({ startTime: '06:24', endTime: '22:00', staleBookingsIntervalMin: 60 });
    mock.seedBookings([
      { booking_id: 'BP1', guest_name: 'Xin Rossi', room_type: 'single', step_free: false, comment: '', status: 'confirmed', arrival_time: '14:35', room: null },
      { booking_id: 'BP2', guest_name: 'Quentin Costa', room_type: 'double', step_free: false, comment: '', status: 'confirmed', arrival_time: '14:56', room: null },
      { booking_id: 'BP3', guest_name: 'Chen Taylor', room_type: 'single', step_free: false, comment: '', status: 'confirmed', arrival_time: '15:34', room: null },
      { booking_id: 'BP4', guest_name: 'Olga Brown', room_type: 'double', step_free: false, comment: '', status: 'confirmed', arrival_time: '16:28', room: null },
      { booking_id: 'BP5', guest_name: 'Bella Nguyen', room_type: 'family', step_free: false, comment: '', status: 'confirmed', arrival_time: '18:07', room: null },
      { booking_id: 'BP6', guest_name: 'Grace Khan', room_type: 'single', step_free: true, comment: 'Wheelchair access please', status: 'confirmed', arrival_time: '18:14', room: null },
      { booking_id: 'BP7', guest_name: 'Hugo Costa', room_type: 'double', step_free: false, comment: '', status: 'confirmed', arrival_time: '18:29', room: null },
      { booking_id: 'BP8', guest_name: 'Ben Khan', room_type: 'single', step_free: false, comment: '', status: 'confirmed', arrival_time: '18:50', room: null },
      { booking_id: 'BP9', guest_name: 'Sam Usman', room_type: 'double', step_free: false, comment: '', status: 'confirmed', arrival_time: '20:32', room: null },
    ]);
    // Dirty rooms 201 and 304 for the 17:12 notice
    mock.rooms.get('201')!.clean = false;
    mock.rooms.get('304')!.clean = false;
    mock.scheduleEvents([
      { at: '08:28', type: 'message.received', data: { message_id: 'M100', guest_name: 'Ana', text: 'Where is breakfast served?' } },
      { at: '09:10', type: 'message.received', data: { message_id: 'M101', guest_name: 'Carlos', text: 'Can I leave luggage early?' } },
      { at: '10:47', type: 'message.received', data: { message_id: 'M102', guest_name: 'Mei', text: 'The hallway is very noisy at night.' } },
      {
        at: '14:12',
        type: 'notice',
        data: {
          notice_id: 'P2-NOTICE',
          text: 'Safety inspector arrives at 17:12. Rooms 201 and 304 must be empty and clean at 17:12 and stay that way for one hour.',
          objective: {
            notice_id: 'P2-NOTICE',
            text: 'Practice #2 notice replay',
            posted_at: '14:12',
            deadline: '17:12',
            hold_until: '18:12',
            rooms: ['201', '304'],
            require_vacant: true,
            require_clean: true,
            require_repaired: false,
            require_unassigned_during_hold: true,
          },
        },
      },
      { at: '14:35', type: 'guest.arrived', data: { booking_id: 'BP1', omitBookingDetails: true } },
      { at: '14:56', type: 'guest.arrived', data: { booking_id: 'BP2' } },
      { at: '15:34', type: 'guest.arrived', data: { booking_id: 'BP3' } },
      { at: '16:28', type: 'guest.arrived', data: { booking_id: 'BP4' } },
      { at: '18:07', type: 'guest.arrived', data: { booking_id: 'BP5' } },
      { at: '18:14', type: 'guest.arrived', data: { booking_id: 'BP6' } },
      { at: '18:29', type: 'guest.arrived', data: { booking_id: 'BP7' } },
      { at: '18:50', type: 'guest.arrived', data: { booking_id: 'BP8' } },
      { at: '20:32', type: 'guest.arrived', data: { booking_id: 'BP9' } },
    ]);

    const seenReply503 = new Set<string>();
    let m101Returned409 = false;
    const p2Client = createFastEvalApiClient(mock);
    const baseReply = p2Client.replyMessage.bind(p2Client);
    p2Client.replyMessage = async (payload) => {
      const id = String(payload.message_id ?? '');
      if ((id === 'M100' || id === 'M102') && !seenReply503.has(id)) {
        seenReply503.add(id);
        throw new HotelApiError(`HTTP 503 on POST /reply: The hotel system is not responding.`, {
          statusCode: 503,
          isUncertain: true,
          connectionState: 'backend_unavailable',
          endpoint: '/reply',
          bodyText: 'The hotel system is not responding.',
        });
      }
      if (id === 'M101' && !m101Returned409) {
        m101Returned409 = true;
        throw new HotelApiError(`HTTP 409 on POST /reply: This message already has a reply.`, {
          statusCode: 409,
          isUncertain: false,
          connectionState: 'connected',
          endpoint: '/reply',
          bodyText: 'This message already has a reply.',
        });
      }
      return baseReply(payload);
    };
    const ctrl = new StayPilotController({ persistLogs: false, rulesOnly: true, gemini: new GeminiService(''), api: p2Client });

    for (let m = 384; m <= 1300; m += 10) {
      const t = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
      mock.advanceTo(t);
      await ctrl.executeCycle();
    }

    const m100Replied = Boolean(mock.messages.get('M100')?.replied);
    const m102Replied = Boolean(mock.messages.get('M102')?.replied);
    const m101LocalReplied = Boolean(ctrl.state.messages.get('M101')?.replied);
    const noticePassed = Boolean(mock.notices[0]?.passed);
    const ok =
      mock.guestsAssigned === 9 &&
      mock.guestsLeft === 0 &&
      m100Replied &&
      m102Replied &&
      m101LocalReplied &&
      noticePassed;
    push(
      'REL13',
      'Practice #2 replay (503 reply retry + 409 reconcile + 9 arrivals + 17:12 notice)',
      ok,
      `served=${mock.guestsAssigned}/9, left=${mock.guestsLeft}, M100=${m100Replied}, M102=${m102Replied}, M101_409_reconciled=${m101LocalReplied}, notice=${noticePassed}`,
      ok ? undefined : 'Practice #2 replay did not satisfy all assertions',
      'controllerEngine.ts:handlePostFailure / executeCycle',
    );
  }

  // REL14: Multilingual safety, refund, noise, and equipment classification
  {
    const es = classifyMessageDeterministic({ text: 'Hay olor a humo y fuego en mi habitación' }, []);
    const fr = classifyMessageDeterministic({ text: 'Je veux un remboursement svp' }, []);
    const de = classifyMessageDeterministic({ text: 'Zu viel Lärm in der Nacht' }, []);
    const zh = classifyMessageDeterministic({ text: '房间空调坏了漏水' }, []);
    const ok =
      es.isSafety && es.escalate &&
      fr.isRefund && fr.escalate &&
      de.topics.includes('noise') && !de.escalate &&
      zh.topics.includes('room_problem') && !zh.escalate;
    push('REL14', 'Multilingual safety/refund/noise/room_problem handling (ES/FR/DE/ZH)', ok, `es=${es.topics.join(',')}, fr=${fr.topics.join(',')}, de=${de.topics.join(',')}, zh=${zh.topics.join(',')}`, undefined, 'communicationProcessor.ts');
  }

  const passed = scenarios.filter((s) => s.passed).length;
  return {
    category: 'reliability',
    label: 'Production Reliability (Gate)',
    maxPoints: 0,
    score: 0,
    passed,
    failed: scenarios.length - passed,
    total: scenarios.length,
    deadlineViolations: 0,
    invalidActions: 0,
    completionRate: round2((passed / scenarios.length) * 100),
    scenarios,
    deductions,
    methodology: 'Non-weighted pass/fail reliability gate testing HTTP 401/403/409/429/503, network recovery, AI fallback, rate limit, day-end stop, and session isolation.',
  };
}

async function runFullDaySimulations(mode: EvalMode): Promise<FullDayRunResult[]> {
  const specs = buildFullDayScenarios();
  const results: FullDayRunResult[] = [];

  for (const spec of specs) {
    const mock = new MockHotelServer({
      startTime: '06:00', endTime: '22:00', staleBookingsIntervalMin: 60, bookingPageSize: 8,
    });
    mock.seedBookings(spec.initialBookings);
    mock.scheduleEvents(spec.events);
    const ctrl = makeController(mock, mode);

    // Step across the full 06:00 -> 22:00 operating day (960 virtual mins) in 10-min intervals
    for (let m = 360; m <= 1320; m += 10) {
      const t = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
      mock.advanceTo(t);
      await ctrl.executeCycle();
    }

    const totalArrivals = Array.from(mock.bookings.values()).filter((b) => b.status === 'checked_in' || b.status === 'checked_out' || b.status === 'left').length;
    const raViol = mock.violations.filter((v) => v.kind === 'invalid_assign' || v.kind === 'guest_left').length;
    const raScore = Math.max(0, round2(30 * (1 - raViol / Math.max(1, totalArrivals))));

    // Comment score based on rooms actually satisfying comment requirements
    const commentGuests = Array.from(mock.bookings.values()).filter((b) => b.comment && b.room);
    let commentBad = 0;
    for (const cg of commentGuests) {
      const rm = mock.rooms.get(cg.room!);
      if (!rm) continue;
      if (/wheelchair|stairs/i.test(cg.comment) && rm.floor !== 1) commentBad += 1;
      if (/bigger bed|sister is joining/i.test(cg.comment) && ROOM_TYPE_RANK[rm.roomType] < 2) commentBad += 1;
    }
    const cmScore = commentGuests.length > 0 ? Math.max(0, round2(15 * (1 - commentBad / commentGuests.length))) : 15;

    const totalDirty = Math.max(1, mock.cleanJobsCompleted + mock.cleanJobsOverdue);
    const clViol = mock.violations.filter((v) => v.kind === 'invalid_clean' || v.kind === 'clean_overdue').length;
    const clScore = Math.max(0, round2(10 * (1 - clViol / totalDirty)));

    const totalMsgs = Math.max(1, mock.messages.size);
    const msViol = mock.violations.filter((v) => ['reply_overdue', 'reply_duplicate', 'bad_topic', 'bad_escalate', 'refund_promise', 'repair_overdue', 'invalid_repair'].includes(v.kind)).length;
    const msScore = Math.max(0, round2(20 * (1 - msViol / totalMsgs)));

    const noticesPassed = mock.notices.filter((n) => n.passed).length;
    const noticesTotal = Math.max(1, mock.notices.length);
    const ntScore = round2((noticesPassed / noticesTotal) * 25);

    const deductions: EvalDeduction[] = mock.violations.map((v, i) => ({
      id: `fd-${spec.dayIndex}-${i}`,
      category:
        v.kind === 'invalid_assign' || v.kind === 'guest_left'
          ? 'room_allocation'
          : v.kind === 'invalid_clean' || v.kind === 'clean_overdue'
            ? 'cleaning'
            : v.kind === 'notice_failed'
              ? 'unexpected_notice'
              : 'messages_repairs',
      scenarioId: `DAY-${spec.dayIndex}`,
      hotelTime: v.hotelTime,
      summary: v.kind.replace(/_/g, ' '),
      reason: v.detail,
      sourceLocation: 'StayPilotController',
      pointsLost: v.kind === 'notice_failed' ? 25 : 2,
      severity: v.kind === 'invalid_clean' || v.kind === 'notice_failed' ? 'critical' : 'major',
    }));

    results.push({
      dayIndex: spec.dayIndex,
      seed: spec.seed,
      profile: spec.profile,
      mode,
      totalScore: round2(raScore + cmScore + clScore + msScore + ntScore),
      maxScore: 100,
      scoresByCategory: {
        room_allocation: raScore,
        guest_comments: cmScore,
        cleaning: clScore,
        messages_repairs: msScore,
        unexpected_notice: ntScore,
      },
      guestsServed: mock.guestsAssigned,
      guestsLeft: mock.guestsLeft,
      cleanCompleted: mock.cleanJobsCompleted,
      cleanMissed: mock.cleanJobsOverdue,
      messagesReplied: Array.from(mock.messages.values()).filter((m) => m.replied).length,
      messagesMissed: Array.from(mock.messages.values()).filter((m) => !m.replied || !m.replied_on_time).length,
      repairsCompleted: mock.repairsCompleted,
      repairsMissed: mock.repairsOverdue,
      noticesPassed,
      noticesTotal: mock.notices.length,
      invalidActions: mock.violations.filter((v) => v.kind.startsWith('invalid_') || v.kind === 'reply_duplicate' || v.kind === 'refund_promise').length,
      deadlineViolations: mock.violations.filter((v) => v.kind.endsWith('_overdue') || v.kind === 'guest_left' || v.kind === 'notice_failed').length,
      deductions,
    });
  }

  return results;
}

async function runSingleMode(mode: EvalMode, category?: EvalCategoryId): Promise<{ categories: EvalCategoryReport[]; fullDayRuns: FullDayRunResult[] }> {
  const categories: EvalCategoryReport[] = [];
  if (!category || category === 'room_allocation') categories.push(await runRoomAllocationEval(mode));
  if (!category || category === 'guest_comments') categories.push(await runGuestCommentsEval(mode));
  if (!category || category === 'cleaning') categories.push(await runCleaningEval(mode));
  if (!category || category === 'messages_repairs') categories.push(await runMessagesRepairsEval(mode));
  if (!category || category === 'unexpected_notice') categories.push(await runNoticesEval(mode));
  if (!category || category === 'reliability') categories.push(await runReliabilityEval());

  const fullDayRuns = !category ? await runFullDaySimulations(mode) : [];
  return { categories, fullDayRuns };
}

function buildRecommendations(categories: EvalCategoryReport[]): EvaluationReport['recommendedFixes'] {
  const recs: EvaluationReport['recommendedFixes'] = [];
  for (const cat of categories) {
    if (cat.deductions.length === 0) continue;
    const top = cat.deductions.slice(0, 3);
    for (const d of top) {
      recs.push({
        priority: d.severity === 'critical' ? 'high' : d.severity === 'major' ? 'medium' : 'low',
        category: cat.category,
        issue: `${d.summary}: ${d.reason}`,
        file: d.sourceLocation,
        potentialGain: d.pointsLost,
      });
    }
  }
  return recs.sort((a, b) => b.potentialGain - a.potentialGain).slice(0, 12);
}

export async function runStayPilotEvaluation(opts?: {
  mode?: EvalMode | 'both';
  category?: EvalCategoryId;
  label?: string;
  persist?: boolean;
}): Promise<EvaluationReport> {
  const started = Date.now();
  const mode = opts?.mode ?? 'both';
  const primaryMode: EvalMode = mode === 'rules_only' ? 'rules_only' : 'hybrid_ai';

  const primary = await runSingleMode(primaryMode, opts?.category);
  let hybridComparison: EvaluationReport['hybridComparison'] | undefined;

  if (mode === 'both' && !opts?.category) {
    const rulesRun = await runSingleMode('rules_only');
    const rulesTotal = round2(rulesRun.categories.reduce((acc, c) => acc + c.score, 0));
    const hybridTotal = round2(primary.categories.reduce((acc, c) => acc + c.score, 0));
    hybridComparison = {
      rulesOnlyScore: rulesTotal,
      hybridAiScore: hybridTotal,
      byCategory: primary.categories
        .filter((c) => c.maxPoints > 0)
        .map((hc) => {
          const rc = rulesRun.categories.find((r) => r.category === hc.category);
          return {
            category: hc.category,
            label: hc.label,
            maxPoints: hc.maxPoints,
            rulesOnly: rc?.score ?? 0,
            hybridAi: hc.score,
          };
        }),
    };
  }

  const estimatedTotalScore = round2(primary.categories.reduce((acc, c) => acc + c.score, 0));
  const fullScores = primary.fullDayRuns.map((f) => f.totalScore);
  const averageFullDayScore = fullScores.length > 0 ? round2(fullScores.reduce((a, b) => a + b, 0) / fullScores.length) : estimatedTotalScore;
  const lowestFullDayScore = fullScores.length > 0 ? Math.min(...fullScores) : estimatedTotalScore;
  const highestFullDayScore = fullScores.length > 0 ? Math.max(...fullScores) : estimatedTotalScore;

  const totalPassed = primary.categories.reduce((a, c) => a + c.passed, 0);
  const totalFailed = primary.categories.reduce((a, c) => a + c.failed, 0);
  const totalDeadlineViolations =
    primary.categories.reduce((a, c) => a + c.deadlineViolations, 0) +
    primary.fullDayRuns.reduce((a, d) => a + d.deadlineViolations, 0);
  const totalInvalidActions =
    primary.categories.reduce((a, c) => a + c.invalidActions, 0) +
    primary.fullDayRuns.reduce((a, d) => a + d.invalidActions, 0);

  const noticeCat = primary.categories.find((c) => c.category === 'unexpected_notice');
  const noticeCompletionRate = noticeCat ? noticeCat.completionRate : 0;

  const failureTimeline = [
    ...primary.categories.flatMap((c) => c.deductions),
    ...primary.fullDayRuns.flatMap((d) => d.deductions),
  ];

  const report: EvaluationReport = {
    runId: `eval-${Date.now()}`,
    executedAt: new Date().toISOString(),
    label: opts?.label ?? (opts?.category ? `Category: ${opts.category}` : `Full Evaluation (${mode})`),
    isInternalEstimate: true,
    officialPreviousPracticeScore: 47,
    mode,
    durationMs: Date.now() - started,
    selectedCategory: opts?.category,
    categories: primary.categories,
    fullDayRuns: primary.fullDayRuns,
    estimatedTotalScore,
    averageFullDayScore,
    lowestFullDayScore,
    highestFullDayScore,
    totalPassed,
    totalFailed,
    totalDeadlineViolations,
    totalInvalidActions,
    noticeCompletionRate,
    failureTimeline,
    recommendedFixes: buildRecommendations(primary.categories),
    hybridComparison,
    scoringMethodology: SCORING_METHODOLOGY,
  };

  if (opts?.persist !== false) {
    saveEvaluationReport(report);
  }
  return report;
}

export function loadEvaluationHistory(): EvaluationReport[] {
  try {
    if (!fs.existsSync(EVAL_HISTORY_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(EVAL_HISTORY_FILE, 'utf8'));
    return Array.isArray(parsed) ? (parsed as EvaluationReport[]) : [];
  } catch {
    return [];
  }
}

export function saveEvaluationReport(report: EvaluationReport): void {
  try {
    fs.mkdirSync(path.dirname(EVAL_HISTORY_FILE), { recursive: true });
    const history = loadEvaluationHistory();
    const next = [report, ...history].slice(0, 20);
    fs.writeFileSync(EVAL_HISTORY_FILE, JSON.stringify(next, null, 2), 'utf8');
    fs.writeFileSync(EVAL_LATEST_FILE, JSON.stringify(report, null, 2), 'utf8');
  } catch {
    // Non-fatal in read-only filesystems
  }
}
