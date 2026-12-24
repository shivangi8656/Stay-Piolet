/**
 * Isolated automated regression test suite for StayPilot — Intelligent Hotel Operations Controller.
 * Covers all 20 mandatory operational regression tests plus live-API connectivity diagnostics.
 * Uses mock fixtures strictly inside this test file; production code connects solely to the real API.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { HotelApiClient } from '../src/server/hotelApiClient.ts';
import { GeminiService } from '../src/server/geminiService.ts';
import { StayPilotController } from '../src/server/controllerEngine.ts';
import { HotelStateManager } from '../src/server/stateManager.ts';
import { EventSyncEngine } from '../src/server/eventSyncEngine.ts';
import {
  validateAssignAction,
  validateCleanAction,
  validateRepairAction,
  validateReplyAction,
} from '../src/server/decisionValidator.ts';
import { optimizeCollectiveAllocations } from '../src/server/roomOptimizer.ts';
import { prioritizeCleaningJobs, prioritizeRepairJobs } from '../src/server/resourceScheduler.ts';
import { classifyMessageDeterministic } from '../src/server/communicationProcessor.ts';
import { analyzeNoticeDeterministic } from '../src/server/incidentController.ts';
import { ALLOWED_TOPICS, HOTEL_CONSTANTS } from '../src/shared/types.ts';

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function allRoomCodes(): string[] {
  const codes: string[] = [];
  for (let f = 1; f <= HOTEL_CONSTANTS.TOTAL_FLOORS; f += 1) {
    for (let u = 1; u <= HOTEL_CONSTANTS.ROOMS_PER_FLOOR; u += 1) {
      codes.push(`${f}0${u}`);
    }
  }
  return codes;
}

/**
 * Returns a HotelStateManager where all 20 rooms have authoritative live `/rooms` state
 * (clean, unoccupied, no cleaner inside), matching the official Azzurro schema.
 */
function makeLiveReadyState(hotelTime = '10:00'): HotelStateManager {
  const state = new HotelStateManager();
  state.applyRoomsResponse({
    hotel_time: hotelTime,
    rooms: allRoomCodes().map((room) => ({
      room,
      occupied_by: null,
      clean: true,
      cleaner_inside: false,
    })),
  });
  return state;
}

test('TEST 1: Double booking cannot receive single room (and unknown room_type is blocked)', () => {
  const state = makeLiveReadyState('12:00');
  state.applyEvent({
    id: 1,
    type: 'guest.arrived',
    hotel_time: '12:00',
    data: { booking_id: 'B-DBL', guest_name: 'Guest D', room_type: 'double' },
  });

  const booking = state.bookings.get('B-DBL')!;
  const singleRes = validateAssignAction({
    booking,
    room: state.rooms.get('301'),
    rooms: Array.from(state.rooms.values()),
    bookings: Array.from(state.bookings.values()),
  });
  assert.equal(singleRes.valid, false);
  assert.match(singleRes.reason, /smaller|requires at least double/i);

  const doubleRes = validateAssignAction({
    booking,
    room: state.rooms.get('303'),
    rooms: Array.from(state.rooms.values()),
    bookings: Array.from(state.bookings.values()),
  });
  assert.equal(doubleRes.valid, true);

  // Missing room_type must NOT default to single and allow assigning a single room
  state.applyEvent({
    id: 2,
    type: 'guest.arrived',
    hotel_time: '12:05',
    data: { booking_id: 'B-UNK' },
  });
  const unkBooking = state.bookings.get('B-UNK')!;
  assert.equal(unkBooking.roomTypeKnown, false);
  const unkRes = validateAssignAction({
    booking: unkBooking,
    room: state.rooms.get('102'),
    rooms: Array.from(state.rooms.values()),
    bookings: Array.from(state.bookings.values()),
  });
  assert.equal(unkRes.valid, false);
  assert.match(unkRes.reason, /room.?type is unknown/i);
});

test('TEST 2: Family booking cannot receive double or single room', () => {
  const state = makeLiveReadyState('12:30');
  state.applyEvent({
    id: 1,
    type: 'guest.arrived',
    hotel_time: '12:30',
    data: { booking_id: 'B-FAM', guest_name: 'Family Guest', room_type: 'family' },
  });
  const booking = state.bookings.get('B-FAM')!;

  const singleRes = validateAssignAction({
    booking,
    room: state.rooms.get('201'),
    rooms: Array.from(state.rooms.values()),
    bookings: Array.from(state.bookings.values()),
  });
  assert.equal(singleRes.valid, false);

  const doubleRes = validateAssignAction({
    booking,
    room: state.rooms.get('203'),
    rooms: Array.from(state.rooms.values()),
    bookings: Array.from(state.bookings.values()),
  });
  assert.equal(doubleRes.valid, false);

  const familyRes = validateAssignAction({
    booking,
    room: state.rooms.get('205'),
    rooms: Array.from(state.rooms.values()),
    bookings: Array.from(state.bookings.values()),
  });
  assert.equal(familyRes.valid, true);
});

test('TEST 3: Single booking can receive larger suitable room (double/family)', () => {
  const state = makeLiveReadyState('11:00');
  state.applyEvent({
    id: 1,
    type: 'guest.arrived',
    hotel_time: '11:00',
    data: { booking_id: 'B-SGL', guest_name: 'Solo Guest', room_type: 'single' },
  });
  const booking = state.bookings.get('B-SGL')!;

  for (const code of ['201', '203', '205']) {
    const res = validateAssignAction({
      booking,
      room: state.rooms.get(code),
      rooms: Array.from(state.rooms.values()),
      bookings: Array.from(state.bookings.values()),
    });
    assert.equal(res.valid, true, `Room ${code} should be allowed for a single booking`);
  }
});

test('TEST 4: Wheelchair comment requires Floor 1 even when step_free is false', () => {
  const state = makeLiveReadyState('18:40');
  state.applyEvent({
    id: 1,
    type: 'guest.arrived',
    hotel_time: '18:40',
    data: {
      booking_id: 'B-WC',
      guest_name: 'Accessibility Guest',
      room_type: 'double',
      step_free: false,
      comment: 'My father uses a wheelchair',
    },
  });
  const booking = state.bookings.get('B-WC')!;
  assert.equal(booking.stepFree, true);
  assert.equal(booking.preferences.mandatory.stepFree, true);

  const f2 = validateAssignAction({
    booking,
    room: state.rooms.get('204'),
    rooms: Array.from(state.rooms.values()),
    bookings: Array.from(state.bookings.values()),
  });
  assert.equal(f2.valid, false);
  assert.match(f2.reason, /Floor 1/i);

  const f1 = validateAssignAction({
    booking,
    room: state.rooms.get('104'),
    rooms: Array.from(state.rooms.values()),
    bookings: Array.from(state.bookings.values()),
  });
  assert.equal(f1.valid, true);

  // Also ensure collective matching preserves Floor 1 step-free room when two arrive together
  const state2 = makeLiveReadyState('10:00');
  for (const room of state2.rooms.values()) {
    if (room.room !== '101' && room.room !== '201') {
      room.occupied = true;
      room.occupiedBy = 'OTHER';
      room.status = 'occupied';
    }
  }
  state2.applyEvent({
    id: 1,
    type: 'guest.arrived',
    hotel_time: '09:58',
    data: { booking_id: 'B1', guest_name: 'Alex', room_type: 'single', step_free: false },
  });
  state2.applyEvent({
    id: 2,
    type: 'guest.arrived',
    hotel_time: '09:59',
    data: { booking_id: 'B2', guest_name: 'Bea', room_type: 'single', step_free: false, comment: 'Cannot climb stairs' },
  });
  const decisions = optimizeCollectiveAllocations({
    waitingGuests: state2.getWaitingQueue(),
    upcomingArrivals: [],
    rooms: Array.from(state2.rooms.values()),
    allBookings: Array.from(state2.bookings.values()),
    hotelTime: '10:00',
  });
  assert.equal(decisions.find((d) => d.bookingId === 'B2')?.room, '101');
  assert.equal(decisions.find((d) => d.bookingId === 'B1')?.room, '201');
});

test('TEST 5: Additional guest comment upgrades single requirement to at least double', () => {
  const state = makeLiveReadyState('14:39');
  state.applyEvent({
    id: 1,
    type: 'guest.arrived',
    hotel_time: '14:39',
    data: {
      booking_id: 'B-UPG',
      guest_name: 'Guest U',
      room_type: 'single',
      comment: 'My sister is joining me now, so we need a bigger bed than I booked',
    },
  });

  const booking = state.bookings.get('B-UPG')!;
  assert.equal(booking.effectiveMinRoomType, 'double');

  const singleRes = validateAssignAction({
    booking,
    room: state.rooms.get('302'),
    rooms: Array.from(state.rooms.values()),
    bookings: Array.from(state.bookings.values()),
  });
  assert.equal(singleRes.valid, false);
  assert.match(singleRes.reason, /double/i);

  const doubleRes = validateAssignAction({
    booking,
    room: state.rooms.get('303'),
    rooms: Array.from(state.rooms.values()),
    bookings: Array.from(state.bookings.values()),
  });
  assert.equal(doubleRes.valid, true);
});

test('TEST 6: Occupied room (including via occupied_by) cannot be cleaned even with forceClean', () => {
  const state = makeLiveReadyState('14:17');
  state.applyRoomsResponse({
    hotel_time: '14:17',
    rooms: [
      { room: '304', occupied_by: 'B1580', clean: false, cleaner_inside: false },
      { room: '303', occupied_by: null, clean: false, cleaner_inside: true },
    ],
  });

  const r304 = state.rooms.get('304')!;
  assert.equal(r304.occupied, true);
  assert.equal(r304.occupiedBy, 'B1580');
  assert.equal(r304.dirty, true);

  const occCheck = validateCleanAction({
    room: r304,
    activeCleanersCount: 0,
    pendingCleanRooms: new Set(),
    forceClean: true, // MUST still reject!
  });
  assert.equal(occCheck.valid, false);
  assert.match(occCheck.reason, /occupied/i);

  const r303 = state.rooms.get('303')!;
  assert.equal(r303.cleanerInside, true);
  const insideCheck = validateCleanAction({
    room: r303,
    activeCleanersCount: 0,
    pendingCleanRooms: new Set(),
    forceClean: true,
  });
  assert.equal(insideCheck.valid, false);
  assert.match(insideCheck.reason, /already active|already being cleaned/i);

  // Also ensure duplicate checked_out event does NOT clear active cleaner on 303
  state.applyEvent({
    id: 99,
    type: 'guest.checked_out',
    hotel_time: '14:18',
    data: { booking_id: 'B1575', room: '303' },
  });
  assert.equal(state.rooms.get('303')!.cleanerInside, true);
  assert.equal(state.rooms.get('303')!.cleaning, true);
});

test('TEST 7: Max 2 cleaners simultaneously', () => {
  const state = makeLiveReadyState('13:00');
  state.applyRoomsResponse({
    hotel_time: '13:00',
    rooms: [
      { room: '101', occupied_by: null, clean: false, cleaner_inside: true },
      { room: '102', occupied_by: null, clean: false, cleaner_inside: true },
      { room: '103', occupied_by: null, clean: false, cleaner_inside: false },
    ],
  });

  assert.equal(state.getActiveCleanersCount(), 2);
  const check = validateCleanAction({
    room: state.rooms.get('103'),
    activeCleanersCount: state.getActiveCleanersCount(),
    pendingCleanRooms: new Set(),
  });
  assert.equal(check.valid, false);
  assert.match(check.reason, /2 cleaners/i);
});

test('TEST 8: Max 1 repair person simultaneously and safety prioritized first', () => {
  const state = makeLiveReadyState('13:00');
  state.ensureMaintenanceTicket('201', 'TV remote broken', '12:50', 'normal');
  state.ensureMaintenanceTicket('304', 'Door lock broken — unsafe to stay', '12:55', 'safety');

  const recs = prioritizeRepairJobs({
    tickets: Array.from(state.maintenanceTickets.values()),
    rooms: Array.from(state.rooms.values()),
    hotelTime: '13:00',
    activeRepairCount: 0,
    pendingRepairRooms: new Set(),
  });
  assert.equal(recs[0].room, '304');

  const busyCheck = validateRepairAction({
    room: state.rooms.get('201'),
    activeRepairCount: 1,
    pendingRepairRooms: new Set(),
  });
  assert.equal(busyCheck.valid, false);
});

test('TEST 9: Newer booking.changed overrides stale /bookings report while report backfills missing fields', () => {
  const state = makeLiveReadyState('12:15');

  // Arrival event arrives without room_type or guest_name
  state.applyEvent({
    id: 5,
    type: 'guest.arrived',
    hotel_time: '12:10',
    data: { booking_id: 'B-BACKFILL' },
  });
  assert.equal(state.bookings.get('B-BACKFILL')?.roomTypeKnown, false);

  // Newer event cancels B-STALE
  state.applyEvent({
    id: 6,
    type: 'booking.cancelled',
    hotel_time: '12:12',
    data: { booking_id: 'B-STALE', guest_name: 'Frank' },
  });

  // Newer booking.changed upgrades B-CHG to family
  state.applyEvent({
    id: 7,
    type: 'booking.changed',
    hotel_time: '12:13',
    data: { booking_id: 'B-CHG', room_type: 'family', comment: 'wheelchair user' },
  });

  // Stale hourly report arrives
  state.applyBookingsReport({
    hotel_time: '12:15',
    bookings: [
      { booking_id: 'B-BACKFILL', guest_name: 'Real Guest Name', room_type: 'double', status: 'confirmed' },
      { booking_id: 'B-STALE', guest_name: 'Frank', room_type: 'double', status: 'confirmed' },
      { booking_id: 'B-CHG', guest_name: 'Changed Guest', room_type: 'single', status: 'confirmed' },
    ],
  });

  // Backfilled static fields, kept newer arrived status
  const bf = state.bookings.get('B-BACKFILL')!;
  assert.equal(bf.guestName, 'Real Guest Name');
  assert.equal(bf.requestedRoomType, 'double');
  assert.equal(bf.roomTypeKnown, true);
  assert.equal(bf.status, 'arrived');

  // Newer cancellation NOT overwritten by stale confirmed report
  assert.equal(state.bookings.get('B-STALE')?.status, 'cancelled');

  // Newer room_type & step_free NOT overwritten by stale single report
  const chg = state.bookings.get('B-CHG')!;
  assert.equal(chg.requestedRoomType, 'family');
  assert.equal(chg.stepFree, true);
  assert.equal(chg.guestName, 'Changed Guest');
});

test('TEST 10: Cancelled bookings cannot receive new room assignments (nor be reopened by stale create)', () => {
  const state = makeLiveReadyState('09:45');
  state.applyEvent({
    id: 1,
    type: 'booking.cancelled',
    hotel_time: '09:19',
    data: { booking_id: 'B-CAN' },
  });
  // Out-of-order stale booking.created arrives after cancellation
  state.applyEvent({
    id: 2,
    type: 'booking.created',
    hotel_time: '09:45',
    data: { booking_id: 'B-CAN', guest_name: 'OutOfOrder', room_type: 'single' },
  });
  const booking = state.bookings.get('B-CAN')!;
  assert.equal(booking.status, 'cancelled');

  const check = validateAssignAction({
    booking,
    room: state.rooms.get('201'),
    rooms: Array.from(state.rooms.values()),
    bookings: Array.from(state.bookings.values()),
  });
  assert.equal(check.valid, false);
  assert.match(check.reason, /cancelled/i);
});

test('TEST 11: Duplicate events (event_id) do not cause duplicate actions', async () => {
  let callCount = 0;
  const api = new HotelApiClient({
    baseUrl: 'https://example.test/api/hotel/v1',
    apiKey: 'test-key',
    rps: 4,
    fetchFn: async () => {
      callCount += 1;
      if (callCount === 1) {
        return makeJsonResponse({
          events: [
            { event_id: 'E-1', type: 'guest.arrived', occurred_at: '09:00', data: { booking_id: 'A' } },
            { event_id: 'E-2', type: 'guest.arrived', occurred_at: '09:01', data: { booking_id: 'B' } },
          ],
          next: 2,
          has_more: true,
        });
      }
      return makeJsonResponse({
        events: [
          { event_id: 'E-2', type: 'guest.arrived', occurred_at: '09:01', data: { booking_id: 'B' } },
          { event_id: 'E-3', type: 'guest.arrived', occurred_at: '09:02', data: { booking_id: 'C' } },
        ],
        next: 3,
        has_more: false,
      });
    },
  });

  const sync = new EventSyncEngine();
  const res = await sync.pollNewEvents(api);
  assert.equal(res.newEvents.length, 3);
  assert.equal(res.duplicates, 1);
  assert.equal(sync.getCursor(), 3);
});

test('TEST 12: Waiting guests are reconsidered immediately when cleaning.finished arrives', async () => {
  let assignedRoom: string | null = null;
  let step = 0;
  const controller = new StayPilotController({
    persistLogs: false,
    rulesOnly: true,
    gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: 'test-key',
      rps: 4,
      fetchFn: async (url, init) => {
        if (init?.method === 'POST' && url.endsWith('/assign')) {
          const body = JSON.parse(String(init.body));
          assignedRoom = body.room;
          return makeJsonResponse({ ok: true });
        }
        if (url.endsWith('/status')) return makeJsonResponse({ hotel_time: step === 0 ? '11:00' : '11:10', status: 'running' });
        if (url.endsWith('/rooms')) {
          return makeJsonResponse({
            rooms: allRoomCodes().map((r) => ({
              room: r,
              occupied_by: r === '203' ? null : 'OCC',
              clean: step > 0 && r === '203',
              cleaner_inside: step === 0 && r === '203',
            })),
          });
        }
        if (url.endsWith('/bookings')) {
          return makeJsonResponse({
            bookings: [{ booking_id: 'B-WAIT', guest_name: 'Waiter', room_type: 'double', status: 'arrived' }],
          });
        }
        if (url.includes('/events')) {
          if (step === 0) {
            return makeJsonResponse({
              events: [{ event_id: 'E1', type: 'guest.arrived', occurred_at: '11:00', data: { booking_id: 'B-WAIT', guest_name: 'Waiter', room_type: 'double' } }],
              next: 1,
              has_more: false,
            });
          }
          return makeJsonResponse({
            events: [{ event_id: 'E2', type: 'cleaning.finished', occurred_at: '11:10', data: { room: '203' } }],
            next: 2,
            has_more: false,
          });
        }
        return makeJsonResponse({});
      },
    }),
  });

  await controller.executeCycle();
  assert.equal(assignedRoom, null, 'Room 203 is still cleaning in step 0');

  step = 1;
  await controller.executeCycle();
  assert.equal(assignedRoom, '203', 'Waiting guest must be assigned immediately once cleaning.finished arrives');
});

test('TEST 13: Two rooms required ready before a deadline are cleaned in parallel (2 cleaners)', async () => {
  const cleanedRooms: string[] = [];
  const controller = new StayPilotController({
    persistLogs: false,
    rulesOnly: true,
    gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: 'test-key',
      rps: 4,
      fetchFn: async (url, init) => {
        if (init?.method === 'POST' && url.endsWith('/clean')) {
          const body = JSON.parse(String(init.body));
          cleanedRooms.push(body.room);
          return makeJsonResponse({ ok: true });
        }
        if (url.endsWith('/status')) return makeJsonResponse({ hotel_time: '15:00', status: 'running' });
        if (url.endsWith('/rooms')) {
          return makeJsonResponse({
            rooms: allRoomCodes().map((r) => ({
              room: r,
              occupied_by: null,
              clean: r !== '202' && r !== '405',
              cleaner_inside: false,
            })),
          });
        }
        if (url.endsWith('/bookings')) return makeJsonResponse({ bookings: [] });
        if (url.includes('/events')) {
          return makeJsonResponse({
            events: [
              {
                event_id: 'N-PAR',
                type: 'notice',
                occurred_at: '15:00',
                data: {
                  notice_id: 'N-PAR',
                  text: 'VIP audit team arrives soon. Rooms 202 and 405 must be empty and clean by 16:00 and stay that way for one hour.',
                },
              },
            ],
            next: 1,
            has_more: false,
          });
        }
        return makeJsonResponse({});
      },
    }),
  });

  await controller.executeCycle();
  assert.deepEqual(cleanedRooms.sort(), ['202', '405']);
  const inc = controller.state.incidents.get('N-PAR')!;
  assert.notEqual(inc.status, 'resolved', 'Notice must NOT resolve on dispatch before cleaning completes');
});

test('TEST 14: Occupied notice-target room is relocated first, then cleaned safely', async () => {
  const actions: string[] = [];
  let occupiedRoom = '304';
  const controller = new StayPilotController({
    persistLogs: false,
    rulesOnly: true,
    gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: 'test-key',
      rps: 4,
      fetchFn: async (url, init) => {
        if (init?.method === 'POST' && url.endsWith('/assign')) {
          const body = JSON.parse(String(init.body));
          actions.push(`assign:${body.booking_id}->${body.room}`);
          occupiedRoom = body.room;
          return makeJsonResponse({ ok: true });
        }
        if (init?.method === 'POST' && url.endsWith('/clean')) {
          const body = JSON.parse(String(init.body));
          actions.push(`clean:${body.room}`);
          return makeJsonResponse({ ok: true });
        }
        if (url.endsWith('/status')) return makeJsonResponse({ hotel_time: '14:10', status: 'running' });
        if (url.endsWith('/rooms')) {
          return makeJsonResponse({
            rooms: allRoomCodes().map((r) => ({
              room: r,
              occupied_by: r === occupiedRoom ? 'B-OCC' : null,
              clean: r !== '304',
              cleaner_inside: false,
            })),
          });
        }
        if (url.endsWith('/bookings')) {
          return makeJsonResponse({
            bookings: [
              { booking_id: 'B-OCC', guest_name: 'Occupant', room_type: 'double', status: 'checked_in', room: occupiedRoom },
            ],
          });
        }
        if (url.includes('/events')) {
          return makeJsonResponse({
            events: [
              {
                event_id: 'N-REL',
                type: 'notice',
                occurred_at: '14:10',
                data: {
                  notice_id: 'N-REL',
                  text: 'Compliance visit: room 304 must be vacant and clean by 17:00 and held for 60 minutes.',
                },
              },
            ],
            next: 1,
            has_more: false,
          });
        }
        return makeJsonResponse({});
      },
    }),
  });

  await controller.executeCycle();
  assert.ok(actions.length >= 2, `Expected relocate + clean, got ${JSON.stringify(actions)}`);
  assert.ok(actions[0].startsWith('assign:B-OCC->'), 'Must relocate occupant BEFORE cleaning');
  assert.notEqual(actions[0], 'assign:B-OCC->304');
  assert.equal(actions[1], 'clean:304', 'Must clean room 304 only after relocation');
});

test('TEST 15: Novel notice interpreted generically without hardcoding practice text', () => {
  const state = makeLiveReadyState('13:15');
  state.rooms.get('202')!.occupied = true;
  state.rooms.get('202')!.occupiedBy = 'B-202';
  state.rooms.get('202')!.status = 'occupied';

  const notice = analyzeNoticeDeterministic({
    noticeId: 'N-NOVEL',
    text: 'Urgent notice: Floor 2 and rooms 301-302 are closed for water leak inspection until 16:30. No new assignments.',
    hotelTime: '13:15',
    rooms: Array.from(state.rooms.values()),
    bookings: [],
  });

  assert.equal(notice.severity, 'critical');
  assert.ok(notice.affectedFloors.includes(2));
  assert.ok(notice.affectedRooms.includes('301'));
  assert.ok(notice.affectedRooms.includes('302'));
  assert.equal(notice.deadline, '16:30');
  assert.ok(notice.prohibitedOperations.includes('no_assign'));
  assert.ok(notice.actions.some((a) => a.actionType === 'restrict_floor'));
  assert.ok(notice.actions.some((a) => a.actionType === 'manual_alert' && a.description.includes('202')));
});

test('TEST 16: Safety and refund messages escalate with accurate topics and reply-once guard', () => {
  const state = makeLiveReadyState('15:00');
  const safetyRes = state.applyEvent({
    id: 50,
    type: 'message.received',
    hotel_time: '15:00',
    data: {
      message_id: 'M-SAFE',
      room: '204',
      guest_name: 'Hannah',
      text: 'There is smoke and sparks coming from the power outlet in room 204!',
    },
  });
  const sMsg = safetyRes.messageToAnalyze!;
  assert.equal(sMsg.isSafety, true);
  assert.equal(sMsg.escalate, true);
  assert.ok(sMsg.topics.includes('safety'));
  assert.equal(sMsg.deadline, '15:30');
  assert.ok(state.maintenanceTickets.size >= 1);

  const refundAnalysis = classifyMessageDeterministic(
    { text: 'The room was noisy last night, I want a refund please.', room: '302' },
    Array.from(state.rooms.values()),
  );
  assert.ok(refundAnalysis.topics.includes('refund'));
  assert.ok(refundAnalysis.topics.includes('noise'));
  assert.equal(refundAnalysis.escalate, true);
  for (const t of refundAnalysis.topics) {
    assert.ok((ALLOWED_TOPICS as readonly string[]).includes(t));
  }

  state.applyEvent({
    id: 60,
    type: 'message.received',
    hotel_time: '16:00',
    data: { message_id: 'M-REF', text: 'I demand a refund', room: '302' },
  });
  const rMsg = state.messages.get('M-REF')!;
  assert.equal(
    validateReplyAction({ message: rMsg, text: 'We will issue you a full refund right away.', topics: ['refund'], escalate: true }).valid,
    false,
  );
  const okReply = validateReplyAction({
    message: rMsg,
    text: 'We have escalated your refund request to management for review.',
    topics: ['refund'],
    escalate: false,
  });
  assert.equal(okReply.valid, true);
  assert.equal(okReply.enforcedEscalate, true);

  state.recordReplySent('M-REF', 'Sent', ['refund'], true, 'rule');
  assert.equal(
    validateReplyAction({ message: state.messages.get('M-REF'), text: 'Again', topics: ['refund'], escalate: true }).valid,
    false,
  );
});

test('TEST 17: Global rolling-window rate limiter enforces <= 4 req/s across concurrent requests', async () => {
  const timestamps: number[] = [];
  const api = new HotelApiClient({
    baseUrl: 'https://example.test/api/hotel/v1',
    apiKey: 'test-key',
    rps: 4,
    fetchFn: async () => {
      timestamps.push(Date.now());
      return makeJsonResponse({ hotel_time: '10:00', status: 'running' });
    },
  });

  await Promise.all(Array.from({ length: 5 }, () => api.getStatus()));
  assert.equal(timestamps.length, 5);
  const elapsedForFive = timestamps[4] - timestamps[0];
  assert.ok(elapsedForFive >= 950, `Expected 5th request delayed by rolling 1s window (>=950ms), got ${elapsedForFive}ms`);
});

test('TEST 18: Uncertain POST responses (timeout / 5xx) reconcile state and never blindly retry /reply', async () => {
  let assignCalls = 0;
  const controllerAssign = new StayPilotController({
    persistLogs: false,
    rulesOnly: true,
    gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: 'test-key',
      rps: 4,
      fetchFn: async (url, init) => {
        if (init?.method === 'POST' && url.endsWith('/assign')) {
          assignCalls += 1;
          const err = new Error('The operation was aborted due to timeout');
          err.name = 'AbortError';
          throw err;
        }
        if (url.endsWith('/status')) return makeJsonResponse({ hotel_time: '10:05', status: 'running' });
        if (url.endsWith('/rooms')) return makeJsonResponse({ rooms: [{ room: '201', occupied_by: 'B-TO', clean: true, cleaner_inside: false }] });
        if (url.endsWith('/bookings')) {
          return makeJsonResponse({ bookings: [{ booking_id: 'B-TO', guest_name: 'Tim', room_type: 'single', status: 'checked_in', room: '201' }] });
        }
        return makeJsonResponse({});
      },
    }),
  });
  controllerAssign.state.applyRoomsResponse({
    hotel_time: '10:00',
    rooms: [{ room: '201', occupied_by: null, clean: true, cleaner_inside: false }],
  });
  controllerAssign.state.applyEvent({
    id: 1,
    type: 'guest.arrived',
    hotel_time: '10:00',
    data: { booking_id: 'B-TO', guest_name: 'Tim', room_type: 'single' },
  });
  const assignRes = await controllerAssign.performAssign('B-TO', '201', 'Timeout test', 'rule', false);
  assert.equal(assignCalls, 1, 'Timed-out POST must NOT be blindly retried');
  assert.equal(assignRes.ok, true);
  assert.match(assignRes.message, /reconciliation/i);

  // Uncertain POST /reply (HTTP 502) must NOT be retried on subsequent calls
  let replyCalls = 0;
  const controllerReply = new StayPilotController({
    persistLogs: false,
    rulesOnly: true,
    gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: 'test-key',
      rps: 4,
      fetchFn: async (url, init) => {
        if (init?.method === 'POST' && url.endsWith('/reply')) {
          replyCalls += 1;
          return makeJsonResponse({ error: 'Bad gateway' }, 502);
        }
        if (url.endsWith('/status')) return makeJsonResponse({ hotel_time: '10:10', status: 'running' });
        if (url.endsWith('/rooms')) return makeJsonResponse({ rooms: [] });
        if (url.endsWith('/bookings')) return makeJsonResponse({ bookings: [] });
        return makeJsonResponse({});
      },
    }),
  });
  controllerReply.state.applyEvent({
    id: 2,
    type: 'message.received',
    hotel_time: '10:10',
    data: { message_id: 'M-502', text: 'Is breakfast included?', room: '101' },
  });
  const r1 = await controllerReply.performReply('M-502', 'Thank you, we will confirm breakfast details shortly.', ['question'], false, 'rule', 'test');
  const r2 = await controllerReply.performReply('M-502', 'Retry attempt', ['question'], false, 'rule', 'test');
  assert.equal(r1.ok, false);
  assert.equal(r2.ok, false);
  assert.equal(replyCalls, 1, 'Uncertain POST /reply must NOT blindly retry');
  assert.match(r2.message, /reply-once/i);
});

test('TEST 19: Slow or unavailable Gemini service does not block core hotel operations', async () => {
  let assignedRoom = '';
  // Stub Gemini service that hangs longer than the cycle
  const slowGemini = {
    isAvailable: true,
    async generateStructuredJson() {
      await new Promise((r) => setTimeout(r, 2_000));
      return { ok: false as const, error: 'timeout' };
    },
  } as unknown as GeminiService;

  const controller = new StayPilotController({
    persistLogs: false,
    rulesOnly: false,
    gemini: slowGemini,
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: 'test-key',
      rps: 4,
      fetchFn: async (url, init) => {
        if (init?.method === 'POST' && url.endsWith('/assign')) {
          assignedRoom = String(JSON.parse(String(init.body)).room);
          return makeJsonResponse({ ok: true });
        }
        if (url.endsWith('/status')) return makeJsonResponse({ hotel_time: '11:00', status: 'running' });
        if (url.endsWith('/rooms')) {
          return makeJsonResponse({
            rooms: allRoomCodes().map((r) => ({ room: r, occupied_by: null, clean: true, cleaner_inside: false })),
          });
        }
        if (url.endsWith('/bookings')) return makeJsonResponse({ bookings: [] });
        if (url.includes('/events')) {
          return makeJsonResponse({
            events: [
              {
                event_id: 'E-FAST',
                type: 'guest.arrived',
                occurred_at: '11:00',
                data: { booking_id: 'B-FAST', guest_name: 'Fast', room_type: 'double', comment: 'quiet room please' },
              },
            ],
            next: 1,
            has_more: false,
          });
        }
        return makeJsonResponse({});
      },
    }),
  });

  const start = Date.now();
  await controller.executeCycle();
  const elapsed = Date.now() - start;
  // 5 API calls at 4 req/s take ~1000ms; hanging Gemini stub takes 2000ms+ (must not stall cycle)
  assert.ok(elapsed < 1_800, `Cycle must not block on slow Gemini (${elapsed}ms)`);
  assert.ok(
    assignedRoom.endsWith('3') || assignedRoom.endsWith('4') || assignedRoom.endsWith('5'),
    `Expected double or family room to be assigned, got "${assignedRoom}"`,
  );
});

test('TEST 20: Automation stops issuing writes when official day finishes', async () => {
  const postCalls: string[] = [];
  const controller = new StayPilotController({
    persistLogs: false,
    rulesOnly: true,
    gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: 'test-key',
      rps: 4,
      fetchFn: async (url, init) => {
        if (init?.method === 'POST') postCalls.push(url);
        if (url.endsWith('/status')) return makeJsonResponse({ hotel_time: '22:00', status: 'finished', finished: true });
        if (url.endsWith('/rooms')) return makeJsonResponse({ rooms: [{ room: '101', occupied_by: null, clean: false, cleaner_inside: false }] });
        if (url.endsWith('/bookings')) return makeJsonResponse({ bookings: [] });
        if (url.includes('/events')) return makeJsonResponse({ events: [], next: 0, has_more: false });
        return makeJsonResponse({});
      },
    }),
  });

  await controller.executeCycle();
  assert.equal(controller.getSnapshot().engineMode, 'finished');
  assert.equal(controller.getSnapshot().runDayFinished, true);

  const assignRes = await controller.performAssign('B1', '101', 'After finish', 'manual', false);
  const cleanRes = await controller.performClean('101', 'After finish', 'manual', false);
  assert.equal(assignRes.ok, false);
  assert.equal(cleanRes.ok, false);
  assert.equal(postCalls.length, 0, 'No POST writes may be issued after the hotel day finishes');
});

test('TEST 21: syncOnce performs read-only GETs and distinguishes 409/401/429 states', async () => {
  const seenCalls: Array<{ method: string; path: string }> = [];
  const controller409 = new StayPilotController({
    persistLogs: false,
    rulesOnly: true,
    gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: 'test-key',
      rps: 4,
      fetchFn: async (url, init) => {
        seenCalls.push({ method: init?.method ?? 'GET', path: new URL(url).pathname + new URL(url).search });
        return makeJsonResponse({ error: 'No hotel day is running. Start one on your interview page.' }, 409);
      },
    }),
  });

  const res409 = await controller409.syncOnce();
  const snap409 = controller409.getSnapshot();
  assert.equal(res409.ok, true);
  assert.equal(res409.message, 'Connected — Waiting for hotel day to start');
  assert.equal(snap409.apiHealth.connected, true);
  assert.equal(snap409.apiHealth.lastError, undefined);
  assert.equal(snap409.apiHealth.failedRequests, 0);
  assert.equal(snap409.apiHealth.connectionState, 'no_active_day');
  assert.equal(snap409.apiHealth.currentRpsCap, 4);
  assert.equal(snap409.summary.cleanAvailableRooms, 0, 'Unfetched placeholder rooms must NOT count as Ready');
  assert.ok(snap409.rooms.every((r) => r.status === 'unknown' && r.hasLiveData === false));
  assert.ok(seenCalls.every((c) => c.method === 'GET'), 'Connectivity sync must never send POST requests');
  assert.equal(snap409.apiHealth.endpointDiagnostics.length, 1);
  assert.deepEqual(
    seenCalls.map((c) => c.path),
    ['/api/hotel/v1/status'],
  );

  const authClient = new HotelApiClient({
    baseUrl: 'https://example.test/api/hotel/v1',
    apiKey: 'wrong-key',
    rps: 4,
    fetchFn: async () => makeJsonResponse({ error: 'Your key is missing or wrong.' }, 401),
  });
  await assert.rejects(() => authClient.getStatus());
  assert.equal(authClient.getHealthStats().connectionState, 'auth_failed');

  const rlClient = new HotelApiClient({
    baseUrl: 'https://example.test/api/hotel/v1',
    apiKey: 'test-key',
    rps: 4,
    maxRetries: 0,
    fetchFn: async () => makeJsonResponse({ error: 'Too many requests' }, 429),
  });
  await assert.rejects(() => rlClient.getStatus());
  assert.equal(rlClient.getHealthStats().connectionState, 'rate_limited');
});

test('TEST 22: HTTP 410 reports day_finished (not disconnected), stops cleanly, and reactivates on a new day', async () => {
  let dayActive = false;
  let roomsCallsWhileFinished = 0;

  const controller = new StayPilotController({
    persistLogs: false,
    rulesOnly: true,
    gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: 'test-key',
      rps: 4,
      fetchFn: async (url) => {
        if (url.endsWith('/status')) {
          return dayActive
            ? makeJsonResponse({ hotel_time: '06:05', status: 'running', running: true, finished: false })
            : makeJsonResponse({ hotel_time: '22:00', running: false, finished: true });
        }
        if (!dayActive) {
          if (url.endsWith('/rooms')) roomsCallsWhileFinished += 1;
          return makeJsonResponse({ error: 'The hotel day is over.' }, 410);
        }
        if (url.endsWith('/rooms')) {
          return makeJsonResponse({
            hotel_time: '06:05',
            rooms: allRoomCodes().map((r) => ({ room: r, occupied_by: null, clean: true, cleaner_inside: false })),
          });
        }
        if (url.endsWith('/bookings')) return makeJsonResponse({ hotel_time: '06:05', bookings: [] });
        if (url.includes('/events')) return makeJsonResponse({ events: [], next: 0, has_more: false });
        return makeJsonResponse({});
      },
    }),
  });

  // A finished status prevents polling the active-day endpoints.
  const syncRes = await controller.syncOnce();
  assert.equal(syncRes.ok, false);
  assert.equal(controller.getSnapshot().apiHealth.connectionState, 'day_finished');
  assert.equal(controller.getSnapshot().runDayFinished, true);
  assert.match(syncRes.message, /finished/i);

  // executeCycle MUST NOT throw or poll /rooms while day is finished
  roomsCallsWhileFinished = 0;
  await controller.executeCycle();
  assert.equal(roomsCallsWhileFinished, 0, 'Must not poll /rooms after /status confirms day finished');
  assert.equal(controller.getSnapshot().engineMode, 'finished');

  // When a new active hotel day starts later, Sync Now clears stale runDayFinished & restores connected state
  dayActive = true;
  const syncNew = await controller.syncOnce();
  assert.equal(syncNew.ok, true);
  assert.equal(controller.getSnapshot().runDayFinished, false);
  assert.equal(controller.getSnapshot().apiHealth.connectionState, 'connected');
  assert.equal(controller.getSnapshot().engineMode, 'idle');

  // Verify backend_unavailable (503) and network_error states
  const svcClient = new HotelApiClient({
    baseUrl: 'https://example.test/api/hotel/v1',
    apiKey: 'test-key',
    rps: 4,
    maxRetries: 0,
    fetchFn: async () => makeJsonResponse({ error: 'Service unavailable' }, 503),
  });
  await assert.rejects(() => svcClient.getStatus());
  assert.equal(svcClient.getHealthStats().connectionState, 'backend_unavailable');

  const netClient = new HotelApiClient({
    baseUrl: 'https://example.test/api/hotel/v1',
    apiKey: 'test-key',
    rps: 4,
    maxRetries: 0,
    fetchFn: async () => {
      throw new TypeError('fetch failed');
    },
  });
  await assert.rejects(() => netClient.getStatus());
  assert.equal(netClient.getHealthStats().connectionState, 'network_error');
});

test('TEST 23: HTTP 503 on POST /reply ("The hotel system is not responding.") retries across cycles and succeeds', async () => {
  let replyAttempts = 0;
  const controller = new StayPilotController({
    persistLogs: false,
    rulesOnly: true,
    gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: 'test-key',
      rps: 4,
      fetchFn: async (url, init) => {
        if (init?.method === 'POST' && url.endsWith('/reply')) {
          replyAttempts += 1;
          if (replyAttempts === 1) {
            return makeJsonResponse({ error: 'The hotel system is not responding.' }, 503);
          }
          return makeJsonResponse({ ok: true });
        }
        if (url.endsWith('/status')) return makeJsonResponse({ hotel_time: '08:30', status: 'running' });
        if (url.endsWith('/rooms')) return makeJsonResponse({ rooms: [] });
        if (url.endsWith('/bookings')) return makeJsonResponse({ bookings: [] });
        return makeJsonResponse({ events: [], next_cursor: 0 });
      },
    }),
  });

  controller.state.applyEvent({
    id: 1,
    type: 'message.received',
    hotel_time: '08:28',
    data: { message_id: 'M100', guest_name: 'Ana', text: 'Where is breakfast served?' },
  });

  await controller.executeCycle();
  assert.equal(replyAttempts, 1);
  assert.equal(controller.state.messages.get('M100')?.replied, false, 'Should stay unreplied after first 503');

  // Next cycle MUST retry and succeed (fixing Practice #2 permanent block!)
  await controller.executeCycle();
  assert.equal(replyAttempts, 2);
  assert.equal(controller.state.messages.get('M100')?.replied, true, 'Should succeed on second attempt after 503 recovery');
});

test('TEST 24: HTTP 503 exhausting 3 attempts on POST /reply halts further automatic retries', async () => {
  let replyAttempts = 0;
  const controller = new StayPilotController({
    persistLogs: false,
    rulesOnly: true,
    gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: 'test-key',
      rps: 4,
      fetchFn: async (url, init) => {
        if (init?.method === 'POST' && url.endsWith('/reply')) {
          replyAttempts += 1;
          return makeJsonResponse({ error: 'The hotel system is not responding.' }, 503);
        }
        if (url.endsWith('/status')) return makeJsonResponse({ hotel_time: '09:00', status: 'running' });
        if (url.endsWith('/rooms')) return makeJsonResponse({ rooms: [] });
        if (url.endsWith('/bookings')) return makeJsonResponse({ bookings: [] });
        return makeJsonResponse({ events: [], next_cursor: 0 });
      },
    }),
  });

  controller.state.applyEvent({
    id: 1,
    type: 'message.received',
    hotel_time: '08:55',
    data: { message_id: 'M-PERSIST-503', guest_name: 'Bo', text: 'What time is checkout?' },
  });

  for (let i = 0; i < 5; i += 1) {
    await controller.executeCycle();
  }
  assert.equal(replyAttempts, 3, 'Must cap 503 retries at 3 attempts');
});

test('TEST 25: HTTP 409 "already has a reply" reconciles locally and keeps connectionState connected', async () => {
  let replyAttempts = 0;
  const controller = new StayPilotController({
    persistLogs: false,
    rulesOnly: true,
    gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: 'test-key',
      rps: 4,
      fetchFn: async (url, init) => {
        if (init?.method === 'POST' && url.endsWith('/reply')) {
          replyAttempts += 1;
          return makeJsonResponse({ error: 'This message already has a reply.' }, 409);
        }
        if (url.endsWith('/status')) return makeJsonResponse({ hotel_time: '11:55', status: 'running' });
        if (url.endsWith('/rooms')) return makeJsonResponse({ rooms: [] });
        if (url.endsWith('/bookings')) return makeJsonResponse({ bookings: [] });
        return makeJsonResponse({ events: [], next_cursor: 0 });
      },
    }),
  });

  controller.state.applyEvent({
    id: 1,
    type: 'message.received',
    hotel_time: '10:00',
    data: { message_id: 'M101', guest_name: 'Carlos', text: 'Can I leave luggage?' },
  });

  const res = await controller.performReply('M101', 'Yes, front desk can note luggage inquiries.', ['early_checkin'], false, 'manual', 'Test');
  assert.equal(res.ok, true);
  assert.equal(controller.state.messages.get('M101')?.replied, true);
  assert.equal(controller.api.getHealthStats().connectionState, 'connected', 'Domain 409 must NOT report no_active_day');

  // Subsequent cycles must NOT send duplicate replies
  await controller.executeCycle();
  assert.equal(replyAttempts, 1);
});

test('TEST 26: Clock restart / new active day resets stale session state without restarting server', async () => {
  let clock = '22:00';
  let status = 'finished';
  let events: Array<Record<string, unknown>> = [
    { id: 1, type: 'message.received', hotel_time: '10:00', data: { message_id: 'M100', text: 'Old day message' } },
  ];

  const controller = new StayPilotController({
    persistLogs: false,
    rulesOnly: true,
    gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: 'test-key',
      rps: 4,
      fetchFn: async (url) => {
        if (url.endsWith('/status')) return makeJsonResponse({ hotel_time: clock, status, finished: status === 'finished' });
        if (url.endsWith('/rooms')) return makeJsonResponse({ hotel_time: clock, rooms: allRoomCodes().map((r) => ({ room: r, occupied_by: null, clean: true, cleaner_inside: false })) });
        if (url.endsWith('/bookings')) return makeJsonResponse({ hotel_time: clock, bookings: [] });
        if (url.includes('/events')) return makeJsonResponse({ events, next_cursor: events.length });
        return makeJsonResponse({});
      },
    }),
  });

  // Session 1
  controller.state.applyStatusResponse({ hotel_time: '22:00', status: 'finished', finished: true });
  controller.state.applyEvent({ id: 1, type: 'message.received', hotel_time: '10:00', data: { message_id: 'M100', text: 'Old' } });
  controller.state.recordReplySent('M100', 'Old reply', ['question'], false, 'rule');
  controller.state.blockRoomForIncident('101', 'Old notice');
  assert.equal(controller.state.messages.get('M100')?.replied, true);

  // Session 2 starts on backend without server restart
  clock = '06:24';
  status = 'running';
  events = [{ id: 1, type: 'message.received', hotel_time: '06:24', data: { message_id: 'M100', text: 'Fresh day message' } }];

  const syncRes = await controller.syncOnce();
  assert.equal(syncRes.ok, true);
  assert.equal(controller.state.hotelTime, '06:24');
  assert.equal(controller.state.rooms.get('101')?.blocked, false, 'Old notice room block must be cleared');
  assert.equal(controller.state.messages.get('M100')?.text, 'Fresh day message', 'Fresh session must ingest ID 1 cleanly');
  assert.equal(controller.state.messages.get('M100')?.replied, false, 'Fresh M100 must NOT inherit old replied=true');
  assert.equal(controller.getSnapshot().engineMode, 'idle', 'New session sync must never auto-start automation');
});

test('TEST 27: Novel notice asking for "any two empty clean rooms" picks feasible rooms without hardcoded codes', () => {
  const state = makeLiveReadyState('15:00');
  state.applyRoomsResponse({
    hotel_time: '15:00',
    rooms: allRoomCodes().map((room) => ({
      room,
      occupied_by: room === '201' || room === '202' ? `B-${room}` : null,
      clean: room !== '301',
      cleaner_inside: false,
    })),
  });

  const incident = analyzeNoticeDeterministic({
    noticeId: 'N-FLEX',
    text: 'VIP delegation needs any two empty clean rooms at 17:00 and held for one hour.',
    hotelTime: '15:00',
    rooms: Array.from(state.rooms.values()),
    bookings: [],
  });

  assert.equal(incident.affectedRooms.length, 2, 'Should auto-select exactly 2 rooms');
  assert.equal(incident.holdUntil, '18:00');
  for (const code of incident.affectedRooms) {
    const rm = state.rooms.get(code)!;
    assert.equal(rm.occupied, false, `Picked room ${code} must be unoccupied`);
    assert.equal(rm.dirty, false, `Picked room ${code} must be clean`);
    assert.notEqual(rm.floor, 1, 'Should preserve Floor 1 step-free rooms when non-Floor-1 rooms exist');
  }
});

test('TEST 28: One unresolved booking (unknown room_type) never blocks another valid arrival', async () => {
  const assigned: Array<{ booking_id: string; room: string }> = [];
  const controller = new StayPilotController({
    persistLogs: false,
    rulesOnly: true,
    gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: 'test-key',
      rps: 4,
      fetchFn: async (url, init) => {
        if (init?.method === 'POST' && url.endsWith('/assign')) {
          assigned.push(JSON.parse(String(init.body)));
          return makeJsonResponse({ ok: true });
        }
        if (url.endsWith('/status')) return makeJsonResponse({ hotel_time: '14:00', status: 'running' });
        if (url.endsWith('/rooms')) return makeJsonResponse({ hotel_time: '14:00', rooms: allRoomCodes().map((r) => ({ room: r, occupied_by: null, clean: true, cleaner_inside: false })) });
        if (url.endsWith('/bookings')) return makeJsonResponse({ hotel_time: '14:00', bookings: [] });
        return makeJsonResponse({ events: [], next_cursor: 0 });
      },
    }),
  });

  controller.state.applyRoomsResponse({
    hotel_time: '14:00',
    rooms: allRoomCodes().map((r) => ({ room: r, occupied_by: null, clean: true, cleaner_inside: false })),
  });
  controller.state.applyEvent({ id: 1, type: 'guest.arrived', hotel_time: '14:00', data: { booking_id: 'B-UNK' } });
  controller.state.applyEvent({ id: 2, type: 'guest.arrived', hotel_time: '14:00', data: { booking_id: 'B-OK', guest_name: 'Maya', room_type: 'double' } });

  await controller.executeCycle();
  assert.equal(assigned.length, 1);
  assert.equal(assigned[0].booking_id, 'B-OK', 'Valid booking must be assigned even while B-UNK waits for room_type');
  assert.equal(controller.state.bookings.get('B-UNK')?.assignedRoom, undefined);
});

test('TEST 29: executeCycle isolates phase errors so one failing step never starves remaining tasks', async () => {
  let replied = false;
  const controller = new StayPilotController({
    persistLogs: false,
    rulesOnly: true,
    gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1',
      apiKey: 'test-key',
      rps: 4,
      fetchFn: async (url, init) => {
        if (url.includes('/events')) return makeJsonResponse({ error: 'Temporary events glitch' }, 503);
        if (init?.method === 'POST' && url.endsWith('/reply')) {
          replied = true;
          return makeJsonResponse({ ok: true });
        }
        if (url.endsWith('/status')) return makeJsonResponse({ hotel_time: '12:00', status: 'running' });
        if (url.endsWith('/rooms')) return makeJsonResponse({ hotel_time: '12:00', rooms: [] });
        if (url.endsWith('/bookings')) return makeJsonResponse({ hotel_time: '12:00', bookings: [] });
        return makeJsonResponse({});
      },
    }),
  });

  controller.state.applyEvent({
    id: 1,
    type: 'message.received',
    hotel_time: '11:58',
    data: { message_id: 'M-ISO', guest_name: 'Leo', text: 'I smell smoke near the stairs!' },
  });

  await controller.executeCycle();
  assert.equal(replied, true, 'Safety reply must still fire even when /events returns 503');
});

test('TEST 30: Multilingual guest messages classify topics and escalate safety/refund properly', () => {
  const esSafety = classifyMessageDeterministic({ text: 'Hay olor a humo y emergencia en la habitación 202' }, []);
  assert.equal(esSafety.isSafety, true);
  assert.equal(esSafety.escalate, true);
  assert.ok(esSafety.topics.includes('safety'));

  const frRefund = classifyMessageDeterministic({ text: 'Je demande un remboursement complet pour la nuit' }, []);
  assert.equal(frRefund.isRefund, true);
  assert.equal(frRefund.escalate, true);
  assert.ok(frRefund.topics.includes('refund'));

  const deNoise = classifyMessageDeterministic({ text: 'Es ist sehr laut im Flur, zu viel Lärm' }, []);
  assert.ok(deNoise.topics.includes('noise'));
  assert.equal(deNoise.escalate, false);

  const zhEquip = classifyMessageDeterministic({ text: '房间303空调坏了，漏水严重' }, []);
  assert.ok(zhEquip.topics.includes('room_problem'));
  assert.equal(zhEquip.escalate, false);

  const zhSafety = classifyMessageDeterministic({ text: '走廊有烟雾着火了，请赶紧处理！' }, []);
  assert.equal(zhSafety.isSafety, true);
  assert.equal(zhSafety.escalate, true);
});


// Production-gap regressions from the 71/100 official practice review.
test('TEST 31: Nine equally flexible arrivals can use the ninth and later eligible rooms', () => {
  const state = makeLiveReadyState('14:00');
  for (let i = 1; i <= 9; i += 1) {
    state.applyEvent({ event_id: i, type: 'guest.arrived', occurred_at: '14:00', data: { booking_id: 'B-WAVE-' + i, room_type: 'single', step_free: false } });
  }
  const bookings = Array.from(state.bookings.values());
  const decisions = optimizeCollectiveAllocations({ waitingGuests: state.getWaitingQueue(), upcomingArrivals: [], rooms: Array.from(state.rooms.values()), allBookings: bookings, hotelTime: state.hotelTime });
  assert.equal(decisions.length, 9);
  assert.equal(new Set(decisions.map((d) => d.room)).size, 9);
});

test('TEST 32: Stale hourly booking occupancy never covers up a verified vacant room', () => {
  const state = makeLiveReadyState('14:00');
  state.applyBookingsReport({ hotel_time: '14:00', bookings: [
    { booking_id: 'B-PREVIOUS', status: 'checked_in', room: '203', room_type: 'double' },
    { booking_id: 'B-ARRIVAL', status: 'confirmed', room_type: 'double' },
  ] });
  state.applyEvent({ event_id: 100, type: 'guest.arrived', occurred_at: '14:00', data: { booking_id: 'B-ARRIVAL' } });
  const room = state.rooms.get('203')!;
  assert.equal(room.occupied, false);
  assert.equal(validateAssignAction({ booking: state.bookings.get('B-ARRIVAL'), room, rooms: Array.from(state.rooms.values()), bookings: Array.from(state.bookings.values()) }).valid, true);
});

test('TEST 33: Nested booking changes update type and accessibility before arrival', () => {
  const state = makeLiveReadyState('14:00');
  state.applyBookingsReport({ hotel_time: '14:00', bookings: [{ booking_id: 'B-NESTED', status: 'confirmed', room_type: 'single', step_free: false }] });
  state.applyEvent({ event_id: 101, type: 'booking.changed', occurred_at: '14:01', data: { booking_id: 'B-NESTED', changes: { room_type: { old: 'single', new: 'double' }, comment: 'My father uses a wheelchair.' } } });
  state.applyEvent({ event_id: 102, type: 'guest.arrived', occurred_at: '14:02', data: { booking_id: 'B-NESTED' } });
  const b = state.bookings.get('B-NESTED')!;
  assert.equal(b.requestedRoomType, 'double');
  assert.equal(b.stepFree, true);
  assert.equal(validateAssignAction({ booking: b, room: state.rooms.get('204'), rooms: Array.from(state.rooms.values()), bookings: Array.from(state.bookings.values()) }).valid, false);
  assert.equal(validateAssignAction({ booking: b, room: state.rooms.get('103'), rooms: Array.from(state.rooms.values()), bookings: Array.from(state.bookings.values()) }).valid, true);
});

test('TEST 34: Replay of old arrival events must not rewind hotel clock or keep expired guests in matching', () => {
  const state = makeLiveReadyState('19:00');
  state.applyEvent({ event_id: 103, type: 'guest.arrived', occurred_at: '17:00', data: { booking_id: 'B-OLD', room_type: 'double' } });
  assert.equal(state.hotelTime, '19:00');
  assert.equal(state.bookings.get('B-OLD')?.waitDeadline, '17:30');
  assert.equal(state.getWaitingQueue().length, 0);
  state.applyEvent({ event_id: 104, type: 'guest.arrived', occurred_at: '19:00', data: { booking_id: 'B-NOW', room_type: 'double' } });
  assert.deepEqual(state.getWaitingQueue().map(b => b.bookingId), ['B-NOW']);
});

test('TEST 35: Later event-page failure delivers earlier page without losing its arrivals', async () => {
  const sync = new EventSyncEngine();
  let attempts = 0;
  const api = {
    async getEvents(after: string | number) {
      attempts += 1;
      if (attempts === 1) return { events: [{ event_id: 'E-A', type: 'guest.arrived', data: { booking_id: 'B-A' } }], next: 1, has_more: true };
      if (attempts === 2) throw new Error('Transient page failure');
      assert.equal(after, 1);
      return { events: [{ event_id: 'E-B', type: 'guest.arrived', data: { booking_id: 'B-B' } }], next: 2, has_more: false };
    },
  } as unknown as HotelApiClient;
  const first = await sync.pollNewEvents(api);
  assert.equal(first.newEvents[0]?.event_id, 'E-A');
  assert.ok(first.partialError);
  const second = await sync.pollNewEvents(api);
  assert.equal(second.newEvents[0]?.event_id, 'E-B');
  assert.equal(sync.getCursor(), 2);
});

test('TEST 36: Stale assigned room does not suppress a new authoritative arrival', () => {
  const state = makeLiveReadyState('14:00');
  state.applyBookingsReport({ hotel_time: '14:00', bookings: [{ booking_id: 'B-STALE-ROOM', room_type: 'double', status: 'checked_in', room: '203' }] });
  state.applyEvent({ event_id: 105, type: 'guest.arrived', occurred_at: '14:00', data: { booking_id: 'B-STALE-ROOM' } });
  assert.deepEqual(state.getWaitingQueue().map(b => b.bookingId), ['B-STALE-ROOM']);
  assert.equal(state.bookings.get('B-STALE-ROOM')?.assignedRoom, undefined);
});

test('standby monitoring is read-only and hydrates a new day without automatically running it', { timeout: 15_000 }, async (t) => {
  let active = false;
  let concurrent = 0;
  let peak = 0;
  const requests: string[] = [];
  const controller = new StayPilotController({
    persistLogs: false,
    rulesOnly: true,
    gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1', apiKey: 'test-key', rps: 4,
      fetchFn: async (url, init) => {
        const path = new URL(url).pathname.split('/').at(-1);
        requests.push(`${init?.method ?? 'GET'} ${path}`);
        peak = Math.max(peak, ++concurrent);
        await new Promise((resolve) => setTimeout(resolve, 10));
        concurrent -= 1;
        if (!active) return makeJsonResponse({ error: 'No hotel day is running.' }, 409);
        if (path === 'status') return makeJsonResponse({ hotel_time: '06:10', running: true });
        if (path === 'rooms') return makeJsonResponse({ rooms: [] });
        if (path === 'bookings') return makeJsonResponse({ bookings: [] });
        return makeJsonResponse({ events: [] });
      },
    }),
  });
  t.after(() => controller.shutdown());
  controller.startMonitoring();
  controller.startMonitoring();
  await waitForHotelState(() => controller.getSnapshot().apiHealth.connectionState === 'no_active_day');
  assert.equal((await controller.performClean('101', 'manual attempt in standby', 'manual', true)).ok, false);
  await Promise.all([controller.syncOnce(), controller.syncOnce()]);
  assert.deepEqual([...new Set(requests)], ['GET status']);

  active = true;
  await waitForHotelState(() => requests.includes('GET events') && Boolean(controller.getSnapshot().lastEventPollAt));
  assert.ok(requests.includes('GET rooms'));
  assert.ok(requests.includes('GET bookings'));
  assert.equal(controller.getSnapshot().engineMode, 'idle');
  assert.equal(controller.setAutoStart(true).ok, false);
  assert.equal(peak, 1);
  assert.ok(requests.every((request) => request.startsWith('GET ')));
});

test('one-day opt-in survives transient errors and clears old-day state before reusing event IDs', { timeout: 30_000 }, async (t) => {
  let phase: 'waiting' | 'outage' | 'first' | 'finished' | 'second' = 'waiting';
  const eventCursors: Array<[string, string | null]> = [];
  const controller = new StayPilotController({
    persistLogs: false,
    rulesOnly: true,
    gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1', apiKey: 'test-key', rps: 4, maxRetries: 0,
      fetchFn: async (url, init) => {
        const target = new URL(url);
        assert.equal(init?.method, 'GET');
        if (phase === 'waiting') return makeJsonResponse({ error: 'No hotel day is running.' }, 409);
        if (phase === 'outage') return makeJsonResponse({ error: 'Temporarily unavailable' }, 503);
        if (phase === 'finished') return makeJsonResponse({ hotel_time: '22:00', finished: true });
        if (target.pathname.endsWith('/status')) return makeJsonResponse({ hotel_time: '06:10', run_id: phase, running: true });
        if (target.pathname.endsWith('/rooms')) return makeJsonResponse({ rooms: [] });
        if (target.pathname.endsWith('/bookings')) return makeJsonResponse({ bookings: [] });
        const after = target.searchParams.get('after');
        eventCursors.push([phase, after]);
        return after === '0'
          ? makeJsonResponse({ events: [{ event_id: 1, type: 'booking.created', hotel_time: '06:10',
              data: { booking_id: phase, guest_name: 'Mock guest', room_type: 'single', arrival_time: '14:00' } }], next: 1 })
          : makeJsonResponse({ events: [], next: 1 });
      },
    }),
  });
  t.after(() => controller.shutdown());
  controller.startMonitoring();
  await waitForHotelState(() => controller.getSnapshot().apiHealth.connectionState === 'no_active_day');
  assert.equal(controller.setAutoStart(true).ok, true);
  phase = 'outage';
  await waitForHotelState(() => controller.getSnapshot().apiHealth.connectionState === 'backend_unavailable');
  assert.equal(controller.getSnapshot().autoStartArmed, true);

  phase = 'first';
  await waitForHotelState(() => controller.getSnapshot().engineMode === 'running');
  assert.equal(controller.getSnapshot().autoStartArmed, false);
  assert.ok(controller.state.bookings.has('first'));
  assert.equal(controller.toggleRoomBlock('101', true, 'Prior day only').ok, true);
  assert.equal(controller.getSnapshot().summary.blockedRooms, 1);
  controller.state.pendingCleanRooms.add('102');

  phase = 'finished';
  await waitForHotelState(() => controller.getSnapshot().runDayFinished);
  assert.equal(controller.setAutoStart(true).ok, true);
  phase = 'second';
  await waitForHotelState(() => controller.getSnapshot().engineMode === 'running' && controller.state.bookings.has('second'));
  assert.equal(controller.getSnapshot().runDayFinished, false);
  assert.equal(controller.getSnapshot().autoStartArmed, false);
  assert.equal(controller.getSnapshot().eventsProcessed, 1);
  assert.equal(controller.state.bookings.has('first'), false);
  assert.equal(controller.getSnapshot().summary.blockedRooms, 0);
  assert.equal(controller.state.pendingCleanRooms.size, 0);
  assert.deepEqual(eventCursors.filter(([, after]) => after === '0'), [['first', '0'], ['second', '0']]);
});

async function waitForHotelState(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 140; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail('Hotel controller did not reach the expected state.');
}


test('explicit floor bounds are mandatory, including a conflict with step-free access', () => {
  const fixtures = [
    ['Street noise keeps me awake, so please put us on floor 3 or higher.', ['305', '405']],
    ['Third floor or above please.', ['305', '405']],
    ['At least the third floor, please.', ['305', '405']],
    ['Not below floor 3.', ['305', '405']],
    ['Second floor or lower.', ['105', '205']],
    ['Ground floor only.', ['105']],
    ['Step-free access needed, at least the third floor.', []],
  ] as const;
  for (const [comment, eligible] of fixtures) {
    const state = makeLiveReadyState();
    state.applyEvent({
      type: 'guest.arrived', hotel_time: '10:00',
      data: { booking_id: 'requirement', room_type: 'family', comment },
    });
    const booking = state.bookings.get('requirement')!;
    state.recomputeBookingRequirements(booking);
    const rooms = Array.from(state.rooms.values());
    assert.deepEqual(rooms.filter((room) => validateAssignAction({ booking, room, rooms, bookings: [booking] }).valid)
      .map((room) => room.room), eligible, comment);
  }
});

test('a booking update can leave a guest with a genuine shortage instead of violating a floor bound', () => {
  const state = makeLiveReadyState();
  const bookingId = 'updated-family';
  state.applyEvent({
    event_id: 1, type: 'booking.created', hotel_time: '10:00',
    data: { booking_id: bookingId, room_type: 'family', comment: 'Quiet, please.' },
  });
  state.applyEvent({
    event_id: 2, type: 'booking.changed', hotel_time: '10:05',
    data: { booking_id: bookingId, changes: { comment: { new: 'At least the third floor.' } } },
  });
  state.applyEvent({ event_id: 3, type: 'guest.arrived', hotel_time: '10:10', data: { booking_id: bookingId } });
  state.applyBookingsReport({ hotel_time: '10:00', bookings: [{ booking_id: bookingId, comment: 'Quiet, please.' }] });
  const booking = state.bookings.get(bookingId)!;
  const available = () => optimizeCollectiveAllocations({
    waitingGuests: state.getWaitingQueue(), allBookings: [booking], upcomingArrivals: [],
    rooms: Array.from(state.rooms.values()), hotelTime: state.hotelTime,
  });
  assert.deepEqual(booking.preferences.mandatory.excludedFloors, [1, 2]);
  assert.equal(state.hotelTime, '10:10');
  state.applyRoomsResponse({ hotel_time: '10:39', rooms: [
    { room: '305', clean: false, cleaner_inside: true, occupied_by: null },
    { room: '405', clean: true, cleaner_inside: false, occupied_by: 'other-booking' },
  ] });
  assert.equal(available().length, 0);
  state.applyEvent({ event_id: 4, type: 'cleaning.finished', hotel_time: '10:39', data: { room: '305' } });
  assert.equal(available()[0]?.room, '305');
});

test('sparse arrivals resolve from delayed wrapped reports and receive rooms in six real controller assignments', { timeout: 25_000 }, async () => {
  let time = '09:00';
  let reportAvailable = false;
  let failFirstAssign = true;
  let arrivalDuringRefresh = false;
  const requests: string[] = [];
  const roomOccupants = new Map<string, string>();
  const assignments = new Map<string, string>();
  type RawHotelEvent = import('../src/shared/types.ts').RawHotelEvent;
  const events: RawHotelEvent[] = [];
  const rows = [
    { booking_id: 'arrival-a', booked_room_type: 'single' },
    { booking_id: 'arrival-b', booked_room_type: 'double', step_free: true },
    { booking_id: 'arrival-c', booked_room_type: 'family', comment: 'Floor 3 or higher.' },
    { booking_id: 'arrival-d', booked_room_type: 'single' },
    { booking_id: 'arrival-e', booked_room_type: 'double' },
    { booking_id: 'arrival-f', booked_room_type: 'family', comment: 'Second floor or lower.' },
  ];
  const controller = new StayPilotController({
    persistLogs: false, rulesOnly: true, gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1', apiKey: 'test-key', rps: 4, maxRetries: 0,
      fetchFn: async (url, init) => {
        const target = new URL(url);
        const path = target.pathname.split('/').at(-1);
        const method = init?.method ?? 'GET';
        requests.push(`${method} ${path}`);
        if (path === 'status') return makeJsonResponse({ hotel_time: time, running: true });
        if (path === 'rooms') {
          if (arrivalDuringRefresh) {
            arrivalDuringRefresh = false;
            arrive('arrival-c');
          }
          return makeJsonResponse({
            hotel_time: time, rooms: allRoomCodes().map((room) => ({
              room, occupied_by: roomOccupants.get(room) ?? null, clean: true, cleaner_inside: false,
            })),
          });
        }
        if (path === 'bookings') return makeJsonResponse({
          hotel_time: time,
          data: { report: { bookings: reportAvailable ? rows.map((booking) => ({ booking, status: 'confirmed' })) : [] } },
        });
        if (path === 'events') {
          const after = Number(target.searchParams.get('after'));
          return makeJsonResponse({ events: events.slice(after), next: events.length, has_more: false });
        }
        if (path === 'reply') return makeJsonResponse({ ok: true });
        if (path === 'assign') {
          const { booking_id, room } = JSON.parse(String(init?.body));
          if (failFirstAssign) {
            failFirstAssign = false;
            return makeJsonResponse({ error: 'Temporary failure before assignment' }, 503);
          }
          assert.equal(assignments.has(booking_id), false);
          assert.equal(roomOccupants.has(room), false);
          roomOccupants.set(room, booking_id);
          assignments.set(booking_id, room);
          return makeJsonResponse({ ok: true });
        }
        assert.fail(`Unexpected mock request: ${method} ${path}`);
      },
    }),
  });
  const arrive = (id: string) => events.push({
    event_id: events.length + 1, type: 'guest.arrived', hotel_time: time, data: { booking_id: id },
  });
  arrive('arrival-a');
  arrive('arrival-b');
  await controller.executeCycle();
  assert.equal(assignments.size, 0, 'Never default an unresolved room type');
  await new Promise((resolve) => setTimeout(resolve, 2_050));
  reportAvailable = true;
  time = '09:08';
  events.push({
    event_id: events.length + 1, type: 'message.received', hotel_time: time,
    data: { message_id: 'safety-first', text: 'I smell smoke and think there is a fire.' },
  });
  await controller.executeCycle();
  const firstAssign = requests.indexOf('POST assign');
  assert.ok(requests.indexOf('POST reply') >= 0 && requests.indexOf('POST reply') < firstAssign);
  assert.ok(requests.slice(firstAssign + 1).includes('GET rooms'), 'Reconcile an uncertain assignment before retrying');

  for (const [at, id] of [
    ['09:12', 'arrival-c'], ['09:30', 'arrival-d'], ['09:48', 'arrival-e'], ['10:00', 'arrival-f'],
  ]) {
    time = at;
    if (id === 'arrival-c') arrivalDuringRefresh = true;
    else arrive(id);
    await controller.executeCycle();
  }
  assert.equal(assignments.size, 6);
  assert.match(assignments.get('arrival-b') ?? '', /^1/);
  assert.match(assignments.get('arrival-c') ?? '', /^[34]05$/);
  assert.match(assignments.get('arrival-f') ?? '', /^[12]05$/);
});


test('practice evidence captures sparse event and booking response shapes without credentials or guest text', async (t) => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createPracticeEvidence } = await import('../src/server/practiceEvidence.ts');
  const dir = await mkdtemp(join(tmpdir(), 'staypilot-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const api = new HotelApiClient({
    baseUrl: 'https://example.test/api/hotel/v1', apiKey: 'test-only-private-value',
    fetchFn: async (url) => makeJsonResponse(url.includes('/events') ? {
      events: [{ event_id: 1, type: 'guest.arrived', data: { booking_id: 'B101' } }], next: 1,
    } : {
      bookings: [{ booking_id: 'B201', guest: 'Private Guest', room_type: 'double',
        comment: 'Private instructions: floor 3 or higher.', api_key: 'test-only-private-value' }],
    }),
  });
  api.observeResponses(createPracticeEvidence(join(dir, 'run.jsonl'), 'a'.repeat(40)));
  await api.getEvents(0);
  await api.getBookings();
  let trace = '';
  for (let attempt = 0; attempt < 30; attempt += 1) {
    trace = await readFile(join(dir, 'run-replay.jsonl'), 'utf8').catch(() => '');
    if (trace.trim().split('\n').length === 3) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const records = trace.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(records.length, 3);
  assert.doesNotMatch(trace, /Private Guest|Private instructions|test-only-private-value/);
  assert.equal(records.find((record) => record.endpoint === '/events').response.events[0].data.booking_id, 'B101');
  const row = records.find((record) => record.endpoint === '/bookings').response.bookings[0];
  assert.equal(row.room_type, 'double');
  assert.deepEqual(row.commentConstraints.excludedFloors, [1, 2]);
});


test('production-shaped hourly report pagination resolves six sparse arrivals through the real controller', { timeout: 30_000 }, async () => {
  // First page shape and booking IDs come from the captured session.
  // Later pages and room availability are synthetic; they model a feasible day.
  const firstIds = ['B6479', 'B6485', 'B6493', 'B6494', 'B6499', 'B6501', 'B6507', 'B6514'];
  const arrivals = [
    { booking_id: 'B6553', room_type: 'single', time: '15:05' },
    { booking_id: 'B6539', room_type: 'double', time: '16:50' },
    { booking_id: 'B6537', room_type: 'double', time: '16:52' },
    { booking_id: 'B6573', room_type: 'family', time: '17:02' },
    { booking_id: 'B6556', room_type: 'single', time: '17:09' },
    { booking_id: 'B6593', room_type: 'family', time: '18:37' },
  ];
  const requests: number[] = [];
  const assigned = new Map<string, string>();
  const events: import('../src/shared/types.ts').RawHotelEvent[] = [];
  let hotelTime = '14:55';
  let transient = true;
  const controller = new StayPilotController({
    persistLogs: false, rulesOnly: true, gemini: new GeminiService(''),
    api: new HotelApiClient({
      baseUrl: 'https://example.test/api/hotel/v1', apiKey: 'test-key', rps: 4, maxRetries: 0,
      fetchFn: async (url, init) => {
        const target = new URL(url);
        if (target.pathname.endsWith('/status')) return makeJsonResponse({ hotel_time: hotelTime, running: true });
        if (target.pathname.endsWith('/rooms')) {
          const occupants = new Map(Array.from(assigned, ([booking, room]) => [room, booking]));
          return makeJsonResponse({ hotel_time: hotelTime, rooms: allRoomCodes().map((room) => ({
            room, occupied_by: occupants.get(room) ?? null, clean: true, cleaner_inside: false,
          })) });
        }
        if (target.pathname.endsWith('/bookings')) {
          const page = Number(target.searchParams.get('page') ?? 1);
          requests.push(page);
          if (page === 2 && transient) {
            transient = false;
            return makeJsonResponse({ error: 'Temporary report outage' }, 503);
          }
          const bookings = page === 1 ? firstIds.map((booking_id) => ({ booking_id, room_type: 'single' }))
            : arrivals.slice((page - 2) * 3, (page - 1) * 3);
          return makeJsonResponse({ report_time: '14:00', page, pages: 3, bookings, hotel_time: hotelTime });
        }
        if (target.pathname.endsWith('/events')) {
          return makeJsonResponse({ events: events.slice(Number(target.searchParams.get('after'))), next: events.length, has_more: false });
        }
        if (target.pathname.endsWith('/assign') && init?.method === 'POST') {
          const { booking_id, room } = JSON.parse(String(init.body));
          const guest = arrivals.find((arrival) => arrival.booking_id === booking_id);
          assert.ok(guest);
          assert.ok(!assigned.has(booking_id) && !Array.from(assigned.values()).includes(room));
          const capacity = /5$/.test(room) ? 3 : /[34]$/.test(room) ? 2 : 1;
          assert.ok(capacity >= ({ single: 1, double: 2, family: 3 }[guest.room_type] ?? Infinity));
          assigned.set(booking_id, room);
          return makeJsonResponse({ ok: true });
        }
        assert.fail(`Unexpected fixture request: ${target.pathname}`);
      },
    }),
  });

  await controller.syncOnce();
  await controller.syncOnce();
  for (const arrival of arrivals) {
    hotelTime = arrival.time;
    events.push({
      event_id: events.length + 1, type: 'guest.arrived', hotel_time: arrival.time,
      data: { booking_id: arrival.booking_id },
    });
    await controller.executeCycle();
  }
  assert.equal(assigned.size, 6, `Assigned ${assigned.size}/6. Booking report pages requested: ${requests.join(', ')}`);
  assert.deepEqual(requests.filter((page) => page > 1), [2, 2, 3], 'Retry the missing page without reloading completed pages');
});
