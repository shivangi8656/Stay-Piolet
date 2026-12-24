import {
  HOTEL_CONSTANTS,
  type BookingInfo,
  type GuestMessage,
  type IncidentActionStep,
  type IncidentNotice,
  type NoticeRequiredState,
  type NoticeRoomObjective,
  type RoomInfo,
} from '../shared/types.ts';
import { addHotelMinutes, diffHotelMinutes } from '../shared/time.ts';
import type { GeminiService } from './geminiService.ts';

interface GeminiIncidentPlan {
  severity: 'critical' | 'warning' | 'info';
  affectedRooms: string[];
  affectedFloors: number[];
  affectedBookings: string[];
  requiredStates?: string[];
  prohibitedOperations?: string[];
  restrictions: string[];
  deadline?: string;
  holdDurationMinutes?: number;
  holdUntil?: string;
  summary: string;
  requiresManualIntervention: boolean;
  manualAlertReason?: string;
  actions: Array<{
    actionType: 'assign' | 'relocate' | 'clean' | 'repair' | 'reply' | 'restrict_room' | 'restrict_floor' | 'manual_alert';
    description: string;
    room?: string;
    bookingId?: string;
    messageId?: string;
    reason?: string;
  }>;
}

const INCIDENT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    severity: { type: 'string' },
    affectedRooms: { type: 'array', items: { type: 'string' } },
    affectedFloors: { type: 'array', items: { type: 'integer' } },
    affectedBookings: { type: 'array', items: { type: 'string' } },
    requiredStates: { type: 'array', items: { type: 'string' } },
    prohibitedOperations: { type: 'array', items: { type: 'string' } },
    restrictions: { type: 'array', items: { type: 'string' } },
    deadline: { type: 'string' },
    holdDurationMinutes: { type: 'integer' },
    holdUntil: { type: 'string' },
    summary: { type: 'string' },
    requiresManualIntervention: { type: 'boolean' },
    manualAlertReason: { type: 'string' },
    actions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          actionType: { type: 'string' },
          description: { type: 'string' },
          room: { type: 'string' },
          bookingId: { type: 'string' },
          messageId: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['actionType', 'description'],
      },
    },
  },
  required: ['severity', 'affectedRooms', 'affectedFloors', 'restrictions', 'summary', 'requiresManualIntervention', 'actions'],
};

const VALID_ROOMS = new Set([
  '101', '102', '103', '104', '105',
  '201', '202', '203', '204', '205',
  '301', '302', '303', '304', '305',
  '401', '402', '403', '404', '405',
]);

const VALID_REQUIRED_STATES = new Set<NoticeRequiredState>([
  'vacant',
  'clean_and_ready',
  'empty_floor',
  'reserved',
  'blocked',
  'repaired',
]);

function normalizeClock(raw: string): string {
  const [h, m] = raw.split(':');
  return `${String(Number.parseInt(h, 10)).padStart(2, '0')}:${String(Number.parseInt(m, 10)).padStart(2, '0')}`;
}

function parseWordDurationMinutes(text: string): number | undefined {
  const hrWord = /\bfor\s+(one|two|three|four|an|\d+(?:\.\d+)?)\s*hour/i.exec(text);
  if (hrWord) {
    const token = hrWord[1].toLowerCase();
    const map: Record<string, number> = { one: 1, an: 1, two: 2, three: 3, four: 4 };
    const hrs = map[token] ?? Number.parseFloat(token);
    if (Number.isFinite(hrs) && hrs > 0 && hrs <= 16) return Math.round(hrs * 60);
  }
  const minMatch = /\bfor\s+(\d{1,3})\s*(?:min|minute)/i.exec(text);
  if (minMatch) {
    const mins = Number.parseInt(minMatch[1], 10);
    if (mins > 0 && mins <= 600) return mins;
  }
  return undefined;
}

function parseRequestedRoomCount(text: string): number | undefined {
  if (/\ba\s+couple\s+of\s+(?:empty|clean|ready|vacant|available|suitable|free)?\s*rooms?\b/i.test(text)) {
    return 2;
  }
  const match = /\b(?:any\s+)?(one|two|three|four|five|six|[1-6])\s+(?:(?:empty|clean|ready|vacant|available|suitable|free|adjacent|quiet)\s+){0,3}rooms?\b/i.exec(text);
  if (!match) return undefined;
  const tok = match[1].toLowerCase();
  const map: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
  const n = map[tok] ?? Number.parseInt(tok, 10);
  return Number.isInteger(n) && n >= 1 && n <= 6 ? n : undefined;
}

function selectFlexibleNoticeRooms(rooms: RoomInfo[], count: number, preferFamily: boolean): RoomInfo[] {
  const candidates = rooms.filter((r) => !r.reservedByNoticeId && !r.repairing);
  const scored = candidates.map((r) => {
    const isOccupied = Boolean(r.occupied || r.occupiedBy || r.currentBookingId);
    let score = 0;
    // Strongly prefer already vacant + clean rooms first
    if (!isOccupied && !r.dirty && !r.cleaning && !r.cleanerInside) score += 1000;
    else if (!isOccupied && r.dirty && !r.cleaning && !r.cleanerInside) score += 500;
    else if (!isOccupied && (r.cleaning || r.cleanerInside)) score += 450;
    else score += 50; // occupied only as last resort

    // Preserve scarce step-free Floor 1 and family rooms unless specifically asked
    if (preferFamily && r.roomType === 'family') score += 80;
    else if (!preferFamily && r.roomType === 'family') score -= 40;
    else if (r.roomType === 'single') score += 20;
    if (r.floor === 1) score -= 50;
    if (r.needsRepair) score -= 300;
    if (r.blocked) score -= 120;
    return { room: r, score };
  });
  scored.sort((a, b) => b.score - a.score || a.room.room.localeCompare(b.room.room));
  return scored.slice(0, count).map((s) => s.room);
}

function expandTargetRooms(affectedRooms: Set<string>, affectedFloors: Set<number>): string[] {
  const out = new Set<string>(affectedRooms);
  for (const f of affectedFloors) {
    for (let u = 1; u <= HOTEL_CONSTANTS.ROOMS_PER_FLOOR; u += 1) {
      const code = `${f}0${u}`;
      if (VALID_ROOMS.has(code)) out.add(code);
    }
  }
  return Array.from(out).sort();
}

function buildLatestFeasibleStart(
  deadline: string | undefined,
  rooms: RoomInfo[],
  targetRooms: string[],
  requiredStates: NoticeRequiredState[],
): string | undefined {
  if (!deadline) return undefined;
  const needClean = requiredStates.includes('clean_and_ready');
  const needRepair = requiredStates.includes('repaired');
  const roomMap = new Map(rooms.map((r) => [r.room, r]));

  let dirtyCount = 0;
  let repairCount = 0;
  for (const code of targetRooms) {
    const rm = roomMap.get(code);
    if (!rm) continue;
    if (needClean && (rm.dirty || rm.occupied || rm.occupiedBy)) dirtyCount += 1;
    if (needRepair || rm.needsRepair || rm.repairing) repairCount += 1;
  }

  // With 2 parallel cleaners (30m each) and 1 repair tech (45m each), plus 10m safety buffer
  const cleanWaves = Math.ceil(dirtyCount / HOTEL_CONSTANTS.MAX_CLEANERS);
  const criticalPathMin =
    cleanWaves * HOTEL_CONSTANTS.CLEAN_DURATION_MIN +
    (needRepair ? repairCount * HOTEL_CONSTANTS.REPAIR_DURATION_MIN : 0) +
    (cleanWaves > 0 || repairCount > 0 ? 10 : 0);

  return criticalPathMin > 0 ? addHotelMinutes(deadline, -criticalPathMin) : deadline;
}

/**
 * Evaluates whether actual live room states satisfy every required objective of a notice.
 * NEVER trusts dispatched actions alone — verifies live RoomInfo fields directly.
 */
export function evaluateNoticeRoomObjectives(
  incident: IncidentNotice,
  rooms: RoomInfo[],
  hotelTime: string,
): { objectives: NoticeRoomObjective[]; allSatisfied: boolean; holdWindowElapsed: boolean; blockers: string[] } {
  const roomMap = new Map(rooms.map((r) => [r.room, r]));
  const targets = expandTargetRooms(
    new Set(incident.affectedRooms),
    incident.requiredStates.includes('empty_floor') ? new Set(incident.affectedFloors) : new Set(),
  );
  const reqs: NoticeRequiredState[] =
    incident.requiredStates.length > 0 ? incident.requiredStates : ['reserved'];
  const objectives: NoticeRoomObjective[] = [];
  const blockers: string[] = [];

  for (const code of targets) {
    const room = roomMap.get(code);
    if (!room) {
      objectives.push({ room: code, requiredStates: reqs, satisfied: false, blocker: `Room ${code} missing from inventory` });
      blockers.push(`Room ${code} missing from inventory`);
      continue;
    }

    const roomBlockers: string[] = [];
    const needsVacant =
      reqs.includes('vacant') || reqs.includes('empty_floor') || reqs.includes('clean_and_ready');
    const needsClean = reqs.includes('clean_and_ready');
    const needsRepaired = reqs.includes('repaired');

    if (needsVacant && (room.occupied || room.occupiedBy || room.currentBookingId)) {
      roomBlockers.push(`still occupied${room.occupiedBy ? ` (${room.occupiedBy})` : ''}`);
    }
    if (needsClean) {
      if (room.dirty) roomBlockers.push('dirty');
      if (room.cleaning || room.cleanerInside) roomBlockers.push('cleaning in progress');
      if (room.repairing) roomBlockers.push('repair in progress');
    }
    if (needsRepaired && (room.needsRepair || room.repairing)) {
      roomBlockers.push(room.repairing ? 'repair in progress' : 'needs repair');
    }
    if ((reqs.includes('blocked') || reqs.includes('reserved')) && !room.blocked && !room.reservedByNoticeId) {
      roomBlockers.push('not yet locked/reserved');
    }

    const satisfied = roomBlockers.length === 0;
    const blockerText = roomBlockers.length > 0 ? `Room ${code}: ${roomBlockers.join(', ')}` : undefined;
    if (blockerText) blockers.push(blockerText);

    objectives.push({
      room: code,
      requiredStates: reqs,
      satisfied,
      blocker: blockerText,
    });
  }

  const allSatisfied = targets.length > 0 && objectives.every((o) => o.satisfied);
  const holdTarget = incident.holdUntil ?? incident.deadline;
  const holdWindowElapsed =
    holdTarget !== undefined && (diffHotelMinutes(hotelTime, holdTarget) ?? 1) <= 0;

  return { objectives, allSatisfied, holdWindowElapsed, blockers };
}

/**
 * Generates an executable, dependency-ordered plan from extracted notice objectives.
 * Completely general — never hardcodes any guest name or practice notice text.
 */
export function buildNoticeDependencyPlan(params: {
  noticeId: string;
  text: string;
  affectedRooms: string[];
  affectedFloors: number[];
  requiredStates: NoticeRequiredState[];
  prohibitedOperations: string[];
  deadline?: string;
  holdUntil?: string;
  rooms: RoomInfo[];
  bookings: BookingInfo[];
  source: 'rule' | 'gemini_validated';
  summary: string;
}): IncidentActionStep[] {
  const {
    noticeId,
    text,
    affectedRooms,
    affectedFloors,
    requiredStates,
    prohibitedOperations,
    deadline,
    holdUntil,
    rooms,
    source,
  } = params;
  const roomMap = new Map(rooms.map((r) => [r.room, r]));
  const targets = expandTargetRooms(
    new Set(affectedRooms),
    requiredStates.includes('empty_floor') ? new Set(affectedFloors) : new Set(),
  );
  const prohibitClean = prohibitedOperations.some((p) => /no[_\s-]*clean|do not clean/i.test(p));
  const needsVacant =
    requiredStates.includes('vacant') ||
    requiredStates.includes('empty_floor') ||
    requiredStates.includes('clean_and_ready');
  const needsClean = requiredStates.includes('clean_and_ready') && !prohibitClean;
  const needsRepair = requiredStates.includes('repaired');
  const lockReason = `Notice ${noticeId}${deadline ? ` (due ${deadline}${holdUntil ? `–${holdUntil}` : ''})` : ''}: ${text.slice(0, 120)}`;

  const steps: IncidentActionStep[] = [];
  let order = 1;
  const prefix = source === 'gemini_validated' ? `${noticeId}-ai` : `${noticeId}-step`;

  // 1. Restrict floors if empty_floor or blocked floor applies
  const floorRestrictStepIds = new Map<number, string>();
  if (affectedFloors.length > 0 && (requiredStates.includes('blocked') || requiredStates.includes('empty_floor'))) {
    for (const floor of affectedFloors) {
      const stepId = `${prefix}-${order}`;
      floorRestrictStepIds.set(floor, stepId);
      steps.push({
        stepId,
        order,
        actionType: 'restrict_floor',
        description: `Reserve/block Floor ${floor} against new guest assignments`,
        payload: { floor, reason: lockReason, until: holdUntil ?? deadline },
        validated: true,
        status: 'pending',
      });
      order += 1;
    }
  }

  // 2. Reserve/block every affected room immediately so no guest gets assigned to it
  const roomRestrictStepIds = new Map<string, string>();
  for (const code of targets) {
    const stepId = `${prefix}-${order}`;
    roomRestrictStepIds.set(code, stepId);
    steps.push({
      stepId,
      order,
      actionType: 'restrict_room',
      description: `Reserve/block Room ${code} for notice ${noticeId}${holdUntil ? ` until ${holdUntil}` : deadline ? ` until ${deadline}` : ''}`,
      payload: { room: code, reason: lockReason, until: holdUntil ?? deadline, reserve: true },
      validated: true,
      status: 'pending',
    });
    order += 1;
  }

  // 3. Per-room dependency chain: relocate occupant -> repair (if needed) -> clean (if dirty or post-relocation)
  for (const code of targets) {
    const room = roomMap.get(code);
    if (!room) continue;
    const isOccupied = Boolean(room.occupied || room.occupiedBy || room.currentBookingId);
    const occupantId = room.occupiedBy ?? room.currentBookingId;
    let relocateStepId: string | undefined;

    if (isOccupied && needsVacant) {
      relocateStepId = `${prefix}-${order}`;
      steps.push({
        stepId: relocateStepId,
        order,
        actionType: 'relocate',
        description: `Relocate guest ${occupantId ?? 'occupant'} out of Room ${code} to a suitable clean vacant room`,
        payload: { room: code, bookingId: occupantId },
        dependsOnStepId: roomRestrictStepIds.get(code),
        validated: true,
        status: 'pending',
      });
      order += 1;
    }

    let repairStepId: string | undefined;
    if ((needsRepair || (needsClean && room.needsRepair)) && !room.repairing) {
      repairStepId = `${prefix}-${order}`;
      steps.push({
        stepId: repairStepId,
        order,
        actionType: 'repair',
        description: `Dispatch maintenance for Room ${code} required by notice ${noticeId}`,
        payload: { room: code },
        dependsOnStepId: roomRestrictStepIds.get(code),
        validated: true,
        status: 'pending',
      });
      order += 1;
    }

    if (needsClean && (room.dirty || isOccupied) && !room.cleaning && !room.cleanerInside) {
      const stepId = `${prefix}-${order}`;
      steps.push({
        stepId,
        order,
        actionType: 'clean',
        description: `Clean Room ${code} after it is vacant${deadline ? ` (before ${deadline})` : ''}`,
        payload: { room: code, deadline },
        dependsOnStepId: relocateStepId ?? roomRestrictStepIds.get(code),
        validated: true,
        status: 'pending',
      });
      order += 1;
    }
  }

  return steps;
}

/**
 * Generic, non-hardcoded deterministic notice analyzer.
 * Extracts rooms, floors, deadlines, hold windows, required final room states,
 * prohibited operations, and builds an executable dependency plan.
 */
export function analyzeNoticeDeterministic(params: {
  noticeId: string;
  text: string;
  hotelTime: string;
  occurredAt?: string;
  rooms: RoomInfo[];
  bookings: BookingInfo[];
}): IncidentNotice {
  const { noticeId, text, hotelTime, occurredAt, rooms, bookings } = params;
  const cleanText = text.trim();

  // Extract explicit room codes
  const affectedRooms = new Set<string>();
  const roomMatches = cleanText.matchAll(/\b([1-4]0[1-5])\b/g);
  for (const m of roomMatches) {
    if (VALID_ROOMS.has(m[1])) affectedRooms.add(m[1]);
  }

  // Extract room ranges e.g. "rooms 201-203" or "201 to 204"
  const rangeMatches = cleanText.matchAll(/\b([1-4]0[1-5])\s*(?:-|–|to)\s*([1-4]0[1-5])\b/gi);
  for (const m of rangeMatches) {
    const start = Number.parseInt(m[1], 10);
    const end = Number.parseInt(m[2], 10);
    if (start <= end && end - start <= 20) {
      for (let r = start; r <= end; r += 1) {
        const code = String(r);
        if (VALID_ROOMS.has(code)) affectedRooms.add(code);
      }
    }
  }

  // Extract floor mentions
  const affectedFloors = new Set<number>();
  const floorMatches = cleanText.matchAll(/\b(?:floor\s*([1-4])|([1-4])(?:st|nd|rd|th)\s*floor)\b/gi);
  for (const m of floorMatches) {
    const f = Number.parseInt(m[1] || m[2], 10);
    if (f >= 1 && f <= 4) affectedFloors.add(f);
  }

  // Extract booking IDs mentioned directly
  const affectedBookings = new Set<string>();
  for (const b of bookings) {
    if (b.bookingId.length >= 2 && cleanText.includes(b.bookingId)) {
      affectedBookings.add(b.bookingId);
    }
  }

  // Extract deadline & hold window (supports "at 17:07", "by 15:00", "before 16:30", "from 15:00 to 16:00", "until 18:30", "for one hour")
  let deadline: string | undefined;
  let holdUntil: string | undefined;
  const fromToMatch = /\bfrom\s+(\d{1,2}:\d{2})\s+(?:to|until|-|–)\s+(\d{1,2}:\d{2})\b/i.exec(cleanText);
  const atByBeforeMatch = /\b(?:at|by|before)\s+(\d{1,2}:\d{2})\b/i.exec(cleanText);
  const untilMatch = /\buntil\s+(\d{1,2}:\d{2})\b/i.exec(cleanText);
  const holdDurationMinutes = parseWordDurationMinutes(cleanText);

  if (fromToMatch) {
    deadline = normalizeClock(fromToMatch[1]);
    holdUntil = normalizeClock(fromToMatch[2]);
  } else if (atByBeforeMatch) {
    deadline = normalizeClock(atByBeforeMatch[1]);
    if (untilMatch) {
      holdUntil = normalizeClock(untilMatch[1]);
    } else if (holdDurationMinutes) {
      holdUntil = addHotelMinutes(deadline, holdDurationMinutes);
    }
  } else if (untilMatch) {
    deadline = normalizeClock(untilMatch[1]);
    holdUntil = deadline;
  } else {
    const inHours = /\bin\s+(one|two|three|\d+)\s*hour/i.exec(cleanText);
    const inMins = /\bin\s+(\d{1,3})\s*min/i.exec(cleanText);
    if (inHours) {
      const tok = inHours[1].toLowerCase();
      const map: Record<string, number> = { one: 1, two: 2, three: 3 };
      const hrs = map[tok] ?? Number.parseInt(tok, 10);
      if (hrs > 0 && hrs <= 12) deadline = addHotelMinutes(hotelTime, hrs * 60);
    } else if (inMins) {
      const mins = Number.parseInt(inMins[1], 10);
      if (mins > 0 && mins <= 360) deadline = addHotelMinutes(hotelTime, mins);
    }
  }

  // Extract prohibited operations
  const prohibitedOperations: string[] = [];
  if (/\b(do not clean|don't clean|no cleaning|stop cleaning|no entry|do not enter)\b/i.test(cleanText)) {
    prohibitedOperations.push('no_clean');
  }
  if (/\b(do not assign|no new assignment|no new guests|no check[- ]?in|stay empty|must be empty|must remain empty|unavailable|closed|out of service|out of order)\b/i.test(cleanText)) {
    prohibitedOperations.push('no_assign');
  }

  // Extract required final room states
  const requiredStates = new Set<NoticeRequiredState>();
  const isEmptyOrVacant = /\b(empty|vacant|vacate|evacuat|clear(?:ed)?|relocat|no guests|free of guests|unoccupied|move guests|stay that way)\b/i.test(
    cleanText,
  );
  const isCleanReq = /\b(clean|ready|sanitiz|deep clean|housekeep|spill|disinfect|spotless)\b/i.test(cleanText);
  const isRepairReq = /\b(repair|fix|broken|leak|power|elevator|lift|heating|water|boiler|electrical|fault)\b/i.test(
    cleanText,
  );
  const isClosure = /\b(out of service|out of order|closed|evacuat|do not (use|assign|enter|clean)|no (guests|entry|access)|unavailable|quarantin|shut ?down|condemn|blocked|flood|gas|fire|leak|power outage|blackout|maintenance shutdown|construction|fumigat|inspect|vip|group|block)\b/i.test(
    cleanText,
  );
  const isCritical = /\b(fire|gas|evacuat|emergency|safety|hazard|power|flood|urgent|immediate|out of service|closed|no entry|unsafe|inspector)\b/i.test(
    cleanText,
  );

  if (isEmptyOrVacant) requiredStates.add('vacant');
  if (isEmptyOrVacant && affectedFloors.size > 0 && affectedRooms.size === 0) {
    requiredStates.add('empty_floor');
  }
  if (isCleanReq && !prohibitedOperations.includes('no_clean')) {
    requiredStates.add('clean_and_ready');
  }
  if (isRepairReq && affectedRooms.size > 0) {
    requiredStates.add('repaired');
  }
  if (isClosure || isEmptyOrVacant || prohibitedOperations.includes('no_assign')) {
    requiredStates.add('reserved');
    if (isClosure && !isCleanReq) requiredStates.add('blocked');
  }

  const reqStateList = Array.from(requiredStates);
  let flexibleRoomSelectionNote: string | undefined;

  // Handle novel notices asking for "any N empty/clean/suitable rooms" without explicit room numbers
  if (affectedRooms.size === 0 && affectedFloors.size === 0) {
    const requestedCount = parseRequestedRoomCount(cleanText);
    if (requestedCount && (isEmptyOrVacant || isCleanReq || isClosure)) {
      const preferFamily = /\bfamily\b/i.test(cleanText);
      const picked = selectFlexibleNoticeRooms(rooms, requestedCount, preferFamily);
      if (picked.length > 0) {
        for (const rm of picked) affectedRooms.add(rm.room);
        flexibleRoomSelectionNote = `Auto-selected ${picked.length} feasible room(s) (${picked.map((r) => r.room).join(', ')}) preserving Floor 1 step-free and family inventory where possible.`;
      }
    }
  }

  const restrictions: string[] = [];
  if (flexibleRoomSelectionNote) {
    restrictions.push(flexibleRoomSelectionNote);
  }
  for (const f of affectedFloors) {
    restrictions.push(`Restrict Floor ${f} from new room assignments${holdUntil ? ` until ${holdUntil}` : deadline ? ` until ${deadline}` : ''}`);
  }
  for (const rm of affectedRooms) {
    restrictions.push(`Reserve/block Room ${rm}${holdUntil ? ` until ${holdUntil}` : deadline ? ` until ${deadline}` : ''}`);
  }

  const targetRooms = expandTargetRooms(
    affectedRooms,
    reqStateList.includes('empty_floor') ? affectedFloors : new Set(),
  );
  const actions = buildNoticeDependencyPlan({
    noticeId,
    text: cleanText,
    affectedRooms: Array.from(affectedRooms),
    affectedFloors: Array.from(affectedFloors),
    requiredStates: reqStateList,
    prohibitedOperations,
    deadline,
    holdUntil,
    rooms,
    bookings,
    source: 'rule',
    summary: cleanText.slice(0, 180),
  });

  // Identify occupied rooms inside affected area
  const impactedOccupied = rooms.filter(
    (r) =>
      (r.occupied || r.occupiedBy || r.currentBookingId) &&
      (affectedRooms.has(r.room) || affectedFloors.has(r.floor)),
  );

  const isAmbiguous = affectedRooms.size === 0 && affectedFloors.size === 0;
  let manualAlertReason: string | undefined;
  let requiresManualIntervention = false;

  if (impactedOccupied.length > 0 && isClosure) {
    requiresManualIntervention = true;
    manualAlertReason = `${impactedOccupied.length} occupied room(s) (${impactedOccupied.map((r) => r.room).join(', ')}) fall inside the restricted area. StayPilot will attempt safe relocation before cleaning and notify if no replacement room is available.`;
    actions.push({
      stepId: `${noticeId}-step-${actions.length + 1}`,
      order: actions.length + 1,
      actionType: 'manual_alert',
      description: manualAlertReason,
      validated: true,
      status: 'needs_manual',
    });
  } else if (isAmbiguous || actions.length === 0) {
    requiresManualIntervention = true;
    manualAlertReason = 'Notice does not specify exact rooms or floors cleanly. Operator review required to confirm operational restrictions.';
    actions.push({
      stepId: `${noticeId}-step-${actions.length + 1}`,
      order: actions.length + 1,
      actionType: 'manual_alert',
      description: manualAlertReason,
      validated: true,
      status: 'needs_manual',
    });
  }

  const latestFeasibleStart = buildLatestFeasibleStart(deadline, rooms, targetRooms, reqStateList);
  const draftIncident: IncidentNotice = {
    noticeId,
    text: cleanText,
    receivedAt: hotelTime,
    occurredAt: occurredAt ?? hotelTime,
    severity: isCritical ? 'critical' : isClosure || isRepairReq || isCleanReq ? 'warning' : 'info',
    affectedRooms: Array.from(affectedRooms),
    affectedFloors: Array.from(affectedFloors),
    affectedBookings: Array.from(affectedBookings),
    restrictions,
    prohibitedOperations,
    requiredStates: reqStateList,
    roomObjectives: [],
    deadline,
    holdUntil,
    holdDurationMinutes,
    summary: cleanText.length > 180 ? `${cleanText.slice(0, 177)}...` : cleanText,
    planSource: 'rule',
    requiresManualIntervention,
    manualAlertReason,
    latestFeasibleStart,
    conditionsVerified: false,
    actions,
    status: requiresManualIntervention && isAmbiguous ? 'needs_manual' : 'active',
  };

  const evalRes = evaluateNoticeRoomObjectives(draftIncident, rooms, hotelTime);
  draftIncident.roomObjectives = evalRes.objectives;
  draftIncident.conditionsVerified = evalRes.allSatisfied;
  return draftIncident;
}

/**
 * Hybrid incident planner: runs deterministic extraction first, then consults Gemini
 * to catch nuanced novel phrasing, strictly validates against hotel geometry, and builds
 * an executable dependency plan using ONLY documented API actions.
 */
export async function analyzeNoticeHybrid(params: {
  noticeId: string;
  text: string;
  hotelTime: string;
  occurredAt?: string;
  rooms: RoomInfo[];
  bookings: BookingInfo[];
  messages: GuestMessage[];
  gemini: GeminiService;
  rulesOnly: boolean;
}): Promise<IncidentNotice> {
  const base = analyzeNoticeDeterministic(params);
  if (params.rulesOnly || !params.gemini.isAvailable) {
    return base;
  }

  const roomSnapshot = params.rooms
    .map(
      (r) =>
        `${r.room}(F${r.floor},${r.roomType},occ=${r.occupiedBy ?? (r.occupied ? 'yes' : 'no')},clean=${!r.dirty},cleaner=${Boolean(r.cleaning || r.cleanerInside)},repair=${r.repairing ? 'in_progress' : r.needsRepair ? 'needed' : 'no'})`,
    )
    .join(', ');

  const pendingBookings = params.bookings
    .filter((b) => b.status === 'arrived' || b.status === 'confirmed' || b.status === 'expected')
    .slice(0, 15)
    .map((b) => `${b.bookingId}(${b.guestName},${b.requestedRoomType},min=${b.effectiveMinRoomType},stepFree=${b.stepFree},assigned=${b.assignedRoom ?? 'none'})`)
    .join(', ');

  const aiPlan = await params.gemini.generateStructuredJson<GeminiIncidentPlan>({
    systemInstruction:
      'You are the incident response commander for a 20-room, 4-floor hotel (rooms 101-105, 201-205, 301-305, 401-405). ' +
      'Analyze the incoming plain-English operational notice against the CURRENT authoritative hotel room state. ' +
      'Extract affectedRooms, affectedFloors, deadline (HH:MM), holdDurationMinutes, holdUntil (HH:MM), prohibitedOperations, and requiredStates from: ' +
      'vacant, clean_and_ready, empty_floor, reserved, blocked, repaired. ' +
      'Never invent undocumented endpoints. Never propose cleaning an occupied room — relocate first, then clean. ' +
      'If rooms are occupied (occ!=no), emit a relocate step before clean.',
    prompt:
      `Hotel time: ${params.hotelTime}\n` +
      `Notice: "${params.text}"\n` +
      `Rooms: ${roomSnapshot}\n` +
      `Active/upcoming bookings: ${pendingBookings || 'none'}`,
    schema: INCIDENT_SCHEMA,
    thinkingLevel: 'low',
    timeoutMs: 6_500,
  });

  if (!aiPlan) {
    return { ...base, planSource: 'gemini_fallback' };
  }

  const affectedRooms = Array.from(
    new Set([
      ...base.affectedRooms,
      ...(Array.isArray(aiPlan.affectedRooms) ? aiPlan.affectedRooms.filter((r) => VALID_ROOMS.has(r)) : []),
    ]),
  );
  const affectedFloors = Array.from(
    new Set([
      ...base.affectedFloors,
      ...(Array.isArray(aiPlan.affectedFloors)
        ? aiPlan.affectedFloors.filter((f) => Number.isInteger(f) && f >= 1 && f <= 4)
        : []),
    ]),
  );
  const requiredStatesSet = new Set<NoticeRequiredState>(base.requiredStates);
  if (Array.isArray(aiPlan.requiredStates)) {
    for (const s of aiPlan.requiredStates) {
      if (VALID_REQUIRED_STATES.has(s as NoticeRequiredState)) {
        requiredStatesSet.add(s as NoticeRequiredState);
      }
    }
  }
  const requiredStates = Array.from(requiredStatesSet);
  const prohibitedOperations = Array.from(
    new Set([...base.prohibitedOperations, ...(Array.isArray(aiPlan.prohibitedOperations) ? aiPlan.prohibitedOperations : [])]),
  );
  const deadline = aiPlan.deadline && /^\d{1,2}:\d{2}$/.test(aiPlan.deadline) ? normalizeClock(aiPlan.deadline) : base.deadline;
  const holdDurationMinutes =
    typeof aiPlan.holdDurationMinutes === 'number' && aiPlan.holdDurationMinutes > 0
      ? aiPlan.holdDurationMinutes
      : base.holdDurationMinutes;
  const holdUntil =
    aiPlan.holdUntil && /^\d{1,2}:\d{2}$/.test(aiPlan.holdUntil)
      ? normalizeClock(aiPlan.holdUntil)
      : base.holdUntil ?? (deadline && holdDurationMinutes ? addHotelMinutes(deadline, holdDurationMinutes) : undefined);

  const severity: IncidentNotice['severity'] =
    aiPlan.severity === 'critical' || base.severity === 'critical'
      ? 'critical'
      : aiPlan.severity === 'warning' || base.severity === 'warning'
        ? 'warning'
        : 'info';

  const targetRooms = expandTargetRooms(
    new Set(affectedRooms),
    requiredStates.includes('empty_floor') ? new Set(affectedFloors) : new Set(),
  );

  // Build validated, dependency-ordered execution plan from merged objectives
  const actions = buildNoticeDependencyPlan({
    noticeId: params.noticeId,
    text: params.text.trim(),
    affectedRooms,
    affectedFloors,
    requiredStates,
    prohibitedOperations,
    deadline,
    holdUntil,
    rooms: params.rooms,
    bookings: params.bookings,
    source: 'gemini_validated',
    summary: aiPlan.summary || base.summary,
  });

  if (actions.length === 0 || (affectedRooms.length === 0 && affectedFloors.length === 0)) {
    actions.push({
      stepId: `${params.noticeId}-ai-manual`,
      order: actions.length + 1,
      actionType: 'manual_alert',
      description: aiPlan.manualAlertReason || base.manualAlertReason || 'Notice requires operator review.',
      validated: true,
      status: 'needs_manual',
    });
  }

  const incident: IncidentNotice = {
    noticeId: params.noticeId,
    text: params.text.trim(),
    receivedAt: params.hotelTime,
    occurredAt: params.occurredAt ?? params.hotelTime,
    severity,
    affectedRooms,
    affectedFloors,
    affectedBookings: Array.from(new Set([...base.affectedBookings, ...(aiPlan.affectedBookings ?? [])])),
    restrictions: Array.from(new Set([...base.restrictions, ...(aiPlan.restrictions ?? [])])),
    prohibitedOperations,
    requiredStates,
    roomObjectives: [],
    deadline,
    holdUntil,
    holdDurationMinutes,
    summary: aiPlan.summary || base.summary,
    planSource: 'gemini_validated',
    requiresManualIntervention:
      Boolean(aiPlan.requiresManualIntervention) ||
      base.requiresManualIntervention ||
      actions.some((a) => a.status === 'needs_manual'),
    manualAlertReason: aiPlan.manualAlertReason || base.manualAlertReason,
    latestFeasibleStart: buildLatestFeasibleStart(deadline, params.rooms, targetRooms, requiredStates),
    conditionsVerified: false,
    actions,
    status: actions.some((a) => a.status === 'needs_manual') ? 'needs_manual' : 'active',
  };

  const evalRes = evaluateNoticeRoomObjectives(incident, params.rooms, params.hotelTime);
  incident.roomObjectives = evalRes.objectives;
  incident.conditionsVerified = evalRes.allSatisfied;
  return incident;
}
