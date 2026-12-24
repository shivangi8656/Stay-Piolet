import {
  HOTEL_CONSTANTS,
  ROOM_TYPE_RANK,
  type BookingInfo,
  type MaintenanceTicket,
  type RoomInfo,
} from '../shared/types.ts';
import { diffHotelMinutes, formatDurationCompact } from '../shared/time.ts';

export interface CleanRecommendation {
  room: string;
  score: number;
  deadline?: string;
  remainingMinutes: number | null;
  slackMinutes: number | null;
  reason: string;
}

export interface RepairRecommendation {
  ticketId: string;
  room: string;
  score: number;
  deadline: string;
  remainingMinutes: number | null;
  slackMinutes: number | null;
  severity: 'safety' | 'high' | 'normal';
  reason: string;
}

/**
 * Deadline-slack housekeeping scheduler.
 * Considers:
 * - Notice-required room deadlines (highest priority when feasible)
 * - Remaining 4-hotel-hour cleaning deadline (slack = remaining - 30m duration)
 * - Whether cleaning this room can immediately unblock waiting or upcoming guests
 * - Room-type scarcity & step_free floor-1 demand
 * - Available cleaners (max 2 simultaneous, 30m duration each)
 */
export function prioritizeCleaningJobs(params: {
  rooms: RoomInfo[];
  waitingQueue: BookingInfo[];
  upcomingArrivals: BookingInfo[];
  hotelTime: string;
  activeCleanersCount: number;
  pendingCleanRooms: Set<string>;
  noticeDeadlinesByRoom?: Map<string, string>;
}): CleanRecommendation[] {
  const {
    rooms,
    waitingQueue,
    upcomingArrivals,
    hotelTime,
    activeCleanersCount,
    pendingCleanRooms,
    noticeDeadlinesByRoom,
  } = params;
  const slotsAvailable = HOTEL_CONSTANTS.MAX_CLEANERS - activeCleanersCount;
  if (slotsAvailable <= 0) return [];

  // Notice target rooms are allowed to be cleaned even though they are reserved/blocked against guest assignment!
  const dirtyRooms = rooms.filter(
    (r) =>
      r.dirty &&
      !r.occupied &&
      !r.occupiedBy &&
      !r.cleaning &&
      !r.cleanerInside &&
      !pendingCleanRooms.has(r.room) &&
      (!r.blocked || Boolean(noticeDeadlinesByRoom?.has(r.room)) || Boolean(r.reservedByNoticeId)),
  );
  if (dirtyRooms.length === 0) return [];

  const cleanReady = rooms.filter(
    (r) =>
      r.hasLiveData &&
      !r.occupied &&
      !r.occupiedBy &&
      !r.dirty &&
      !r.cleaning &&
      !r.cleanerInside &&
      !r.repairing &&
      !r.blocked,
  );
  const cleanStepFree = cleanReady.filter((r) => r.floor === 1).length;
  const cleanByType = {
    single: cleanReady.filter((r) => r.roomType === 'single').length,
    double: cleanReady.filter((r) => r.roomType === 'double').length,
    family: cleanReady.filter((r) => r.roomType === 'family').length,
  };

  const waitingStepFree = waitingQueue.filter((b) => (b.stepFree || b.preferences.mandatory.stepFree) && !b.assignedRoom).length;
  const waitingFamily = waitingQueue.filter((b) => (b.effectiveMinRoomType ?? b.requestedRoomType) === 'family' && !b.assignedRoom).length;
  const waitingDouble = waitingQueue.filter((b) => (b.effectiveMinRoomType ?? b.requestedRoomType) === 'double' && !b.assignedRoom).length;
  const waitingSingle = waitingQueue.filter((b) => (b.effectiveMinRoomType ?? b.requestedRoomType) === 'single' && !b.assignedRoom).length;

  const upcomingStepFree = upcomingArrivals.filter((b) => (b.stepFree || b.preferences.mandatory.stepFree) && !b.assignedRoom).length;
  const upcomingByType = {
    single: upcomingArrivals.filter((b) => (b.effectiveMinRoomType ?? b.requestedRoomType) === 'single' && !b.assignedRoom).length,
    double: upcomingArrivals.filter((b) => (b.effectiveMinRoomType ?? b.requestedRoomType) === 'double' && !b.assignedRoom).length,
    family: upcomingArrivals.filter((b) => (b.effectiveMinRoomType ?? b.requestedRoomType) === 'family' && !b.assignedRoom).length,
  };

  const recs: CleanRecommendation[] = dirtyRooms.map((room) => {
    let score = 0;
    const reasons: string[] = [];

    const noticeDeadline = noticeDeadlinesByRoom?.get(room.room);
    const effectiveDeadline = noticeDeadline ?? room.cleanDeadline;
    const remainingMinutes = effectiveDeadline ? diffHotelMinutes(hotelTime, effectiveDeadline) : null;
    const slackMinutes = remainingMinutes !== null ? remainingMinutes - HOTEL_CONSTANTS.CLEAN_DURATION_MIN : null;
    const sinceCheckout = room.dirtySince ? diffHotelMinutes(room.dirtySince, hotelTime) : null;

    // 0. Notice-required target room (deadline-slack critical)
    if (noticeDeadline) {
      const noticeRem = diffHotelMinutes(hotelTime, noticeDeadline);
      const noticeSlack = noticeRem !== null ? noticeRem - HOTEL_CONSTANTS.CLEAN_DURATION_MIN : 60;
      score += noticeSlack <= 30 ? 450 : noticeSlack <= 90 ? 320 : 210;
      reasons.push(`Required by active notice (due ${noticeDeadline}, slack ${formatDurationCompact(noticeSlack)})`);
    }

    // 1. Prevent arriving/waiting guests from leaving (highest normal priority)
    if (room.floor === 1 && waitingStepFree > cleanStepFree) {
      score += 180;
      reasons.push('Unblocks waiting step_free guest');
    } else if (room.roomType === 'family' && waitingFamily > cleanByType.family) {
      score += 165;
      reasons.push('Unblocks waiting family booking');
    } else if (room.roomType === 'double' && waitingDouble > cleanByType.double) {
      score += 145;
      reasons.push('Unblocks waiting double booking');
    } else if (room.roomType === 'single' && waitingSingle > cleanByType.single) {
      score += 130;
      reasons.push('Unblocks waiting single booking');
    } else if (
      waitingQueue.some((b) => !b.assignedRoom && ROOM_TYPE_RANK[room.roomType] >= ROOM_TYPE_RANK[b.effectiveMinRoomType ?? b.requestedRoomType]) &&
      cleanReady.length === 0
    ) {
      score += 140;
      reasons.push('Zero clean rooms ready for waiting guest');
    }

    // 2. Remaining deadline urgency (slack-based)
    if (room.cleanDeadline) {
      const cleanRem = diffHotelMinutes(hotelTime, room.cleanDeadline);
      if (cleanRem !== null) {
        if (cleanRem <= 35) {
          score += 150;
          reasons.push(`Critical 4h clean deadline (${formatDurationCompact(cleanRem)} left)`);
        } else if (cleanRem <= 75) {
          score += 100;
          reasons.push(`Approaching clean deadline (${formatDurationCompact(cleanRem)} left)`);
        } else {
          score += Math.max(0, 240 - cleanRem) * 0.25;
          reasons.push(`Clean deadline in ${formatDurationCompact(cleanRem)}`);
        }
      }
    } else if (sinceCheckout !== null && sinceCheckout > 0) {
      score += Math.min(80, sinceCheckout * 0.4);
      reasons.push(`Dirty for ${formatDurationCompact(sinceCheckout)}`);
    }

    // 3. Upcoming room-type & step-free demand
    if (room.floor === 1 && upcomingStepFree > cleanStepFree) {
      score += 40;
      reasons.push('Upcoming step_free demand');
    }
    const typeGap = upcomingByType[room.roomType] - cleanByType[room.roomType];
    if (typeGap > 0) {
      score += Math.min(45, typeGap * 15);
      reasons.push(`High upcoming ${room.roomType} demand`);
    }

    if (room.roomType === 'family') score += 8;
    if (room.floor === 1) score += 6;

    // Slight penalty if room currently awaits repair (unless deadline imminent or notice requires it)
    if (room.needsRepair && !noticeDeadline && (remainingMinutes === null || remainingMinutes > 60)) {
      score -= 10;
      reasons.push('Note: also needs repair');
    }

    return {
      room: room.room,
      score: Math.round(score),
      deadline: effectiveDeadline,
      remainingMinutes,
      slackMinutes,
      reason: reasons.length > 0 ? reasons.join(' · ') : `Dirty room ${room.room} ready for turnover`,
    };
  });

  recs.sort((a, b) => b.score - a.score);
  return recs;
}

/**
 * Maintenance scheduler for the single repair person (45 hotel minutes per repair, 2h deadline).
 * Prioritizes safety hazards, guest impact (occupied/blocked room), and approaching deadlines.
 */
export function prioritizeRepairJobs(params: {
  tickets: MaintenanceTicket[];
  rooms: RoomInfo[];
  hotelTime: string;
  activeRepairCount: number;
  pendingRepairRooms: Set<string>;
  noticeDeadlinesByRoom?: Map<string, string>;
}): RepairRecommendation[] {
  const { tickets, rooms, hotelTime, activeRepairCount, pendingRepairRooms, noticeDeadlinesByRoom } = params;
  if (activeRepairCount >= HOTEL_CONSTANTS.MAX_REPAIR_STAFF) return [];

  const roomMap = new Map(rooms.map((r) => [r.room, r]));
  const openTickets = tickets.filter(
    (t) => t.status === 'pending' && !pendingRepairRooms.has(t.room) && roomMap.has(t.room),
  );

  const recs: RepairRecommendation[] = openTickets.map((ticket) => {
    const room = roomMap.get(ticket.room)!;
    let score = 0;
    const reasons: string[] = [];
    const noticeDeadline = noticeDeadlinesByRoom?.get(ticket.room);
    const effectiveDeadline = noticeDeadline ?? ticket.deadline;
    const remainingMinutes = diffHotelMinutes(hotelTime, effectiveDeadline);
    const slackMinutes = remainingMinutes !== null ? remainingMinutes - HOTEL_CONSTANTS.REPAIR_DURATION_MIN : null;

    if (noticeDeadline) {
      const noticeRem = diffHotelMinutes(hotelTime, noticeDeadline);
      const noticeSlack = noticeRem !== null ? noticeRem - HOTEL_CONSTANTS.REPAIR_DURATION_MIN : 60;
      score += noticeSlack <= 45 ? 360 : 240;
      reasons.push(`Required by active notice (due ${noticeDeadline}, slack ${formatDurationCompact(noticeSlack)})`);
    }

    if (ticket.severity === 'safety') {
      score += 300;
      reasons.push('Safety-critical maintenance issue');
    } else if (ticket.severity === 'high') {
      score += 120;
      reasons.push('High guest-impact equipment issue');
    } else {
      score += 50;
    }

    if (room.occupied || room.occupiedBy) {
      score += 55;
      reasons.push('Currently occupied by guest');
    }
    if (room.floor === 1) {
      score += 15;
      reasons.push('Floor 1 accessible inventory');
    }
    if (room.roomType === 'family') {
      score += 10;
    }

    if (remainingMinutes !== null) {
      if (remainingMinutes <= 45) {
        score += 140;
        reasons.push(`Urgent repair deadline (${formatDurationCompact(remainingMinutes)} left)`);
      } else {
        score += Math.max(0, 120 - remainingMinutes) * 0.7;
        reasons.push(`Repair deadline in ${formatDurationCompact(remainingMinutes)}`);
      }
    }

    return {
      ticketId: ticket.ticketId,
      room: ticket.room,
      score: Math.round(score),
      deadline: effectiveDeadline,
      remainingMinutes,
      slackMinutes,
      severity: ticket.severity,
      reason: reasons.length > 0 ? reasons.join(' · ') : `Repair ticket: ${ticket.issue}`,
    };
  });

  recs.sort((a, b) => b.score - a.score);
  return recs;
}
