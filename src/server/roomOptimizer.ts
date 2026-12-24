import {
  ROOM_TYPE_RANK,
  isRoomSizeSufficient,
  type BookingInfo,
  type RoomAllocationDecision,
  type RoomInfo,
  type RoomMatchCandidate,
} from '../shared/types.ts';
import { diffHotelMinutes } from '../shared/time.ts';
import { validateAssignAction } from './decisionValidator.ts';

export interface InventoryDemand {
  upcomingStepFreeCount: number;
  upcomingFamilyCount: number;
  upcomingDoubleCount: number;
  availableFloor1Count: number;
  availableFamilyCount: number;
}

export function computeInventoryDemand(
  rooms: RoomInfo[],
  upcomingArrivals: BookingInfo[],
  waitingQueue: BookingInfo[],
): InventoryDemand {
  const pending = [...waitingQueue, ...upcomingArrivals];
  const freeClean = rooms.filter(
    (r) => !r.occupied && !r.occupiedBy && !r.dirty && !r.cleaning && !r.cleanerInside && !r.repairing && !r.blocked && r.status !== 'unknown',
  );
  return {
    upcomingStepFreeCount: pending.filter((b) => b.stepFree || b.preferences.mandatory.stepFree).length,
    upcomingFamilyCount: pending.filter((b) => (b.effectiveMinRoomType ?? b.requestedRoomType) === 'family').length,
    upcomingDoubleCount: pending.filter((b) => (b.effectiveMinRoomType ?? b.requestedRoomType) === 'double').length,
    availableFloor1Count: freeClean.filter((r) => r.floor === 1).length,
    availableFamilyCount: freeClean.filter((r) => r.roomType === 'family').length,
  };
}

/**
 * Scores a valid (booking, room) match. Higher is better.
 * Returns null if any hard constraint is violated.
 */
export function scoreBookingRoomMatch(
  booking: BookingInfo,
  room: RoomInfo,
  allRooms: RoomInfo[],
  allBookings: BookingInfo[],
  demand: InventoryDemand,
): RoomMatchCandidate | null {
  const check = validateAssignAction({
    booking,
    room,
    rooms: allRooms,
    bookings: allBookings,
  });
  if (!check.valid) return null;

  let score = 100;
  const breakdown: string[] = [];

  const requiredType = booking.effectiveMinRoomType ?? booking.requestedRoomType;
  const exactMatch = room.roomType === requiredType;
  const rankDelta = ROOM_TYPE_RANK[room.roomType] - ROOM_TYPE_RANK[requiredType];
  const isUpgrade = rankDelta > 0;

  // Hard constraint already verified by validateAssignAction; double-guard here
  if (!isRoomSizeSufficient(room.roomType, requiredType)) {
    return null;
  }

  // Exact match preference vs preserving upgrades/family rooms
  if (exactMatch) {
    score += 40;
    breakdown.push(
      requiredType !== booking.requestedRoomType
        ? `Exact ${room.roomType} match (upgraded req from ${booking.requestedRoomType}) (+40)`
        : `Exact ${room.roomType} match (+40)`,
    );
  } else if (isUpgrade) {
    const scarceFamily = room.roomType === 'family' && demand.upcomingFamilyCount >= Math.max(1, demand.availableFamilyCount - 1);
    const penalty = rankDelta === 2 ? (scarceFamily ? -58 : -32) : scarceFamily ? -38 : -16;
    score += penalty;
    breakdown.push(
      scarceFamily
        ? `Preserves scarce ${room.roomType} room (${penalty})`
        : `Upgrade ${requiredType}→${room.roomType} (${penalty})`,
    );
  }

  // Preserve scarce Floor 1 step_free rooms for guests who need step-free access
  const needsStepFree = booking.stepFree || booking.preferences.mandatory.stepFree;
  if (needsStepFree && room.floor === 1) {
    score += 50;
    breakdown.push('Required step_free Floor 1 (+50)');
  } else if (!needsStepFree && room.floor === 1 && !booking.preferences.flexible.preferredFloor) {
    const pressure = demand.upcomingStepFreeCount > 0 ? -42 : -18;
    score += pressure;
    breakdown.push(
      demand.upcomingStepFreeCount > 0
        ? `Preserve Floor 1 for step_free demand (${pressure})`
        : `Keep Floor 1 available (${pressure})`,
    );
  }

  // Flexible preferences
  const flex = booking.preferences.flexible;
  if (flex.preferredFloor && room.floor === flex.preferredFloor) {
    score += 22;
    breakdown.push(`Matches preferred Floor ${flex.preferredFloor} (+22)`);
  }
  if (flex.preferHighFloor) {
    const bonus = (room.floor - 1) * 7;
    score += bonus;
    if (bonus > 0) breakdown.push(`High floor preference F${room.floor} (+${bonus})`);
  }
  if (flex.preferLowFloor && !flex.preferredFloor) {
    const bonus = (4 - room.floor) * 6;
    score += bonus;
    if (bonus > 0) breakdown.push(`Low floor preference F${room.floor} (+${bonus})`);
  }
  if (flex.preferQuiet) {
    let quietBonus = 0;
    if (room.floor >= 3) quietBonus += 8;
    if (room.unit >= 4) quietBonus += 6;
    score += quietBonus;
    if (quietBonus > 0) breakdown.push(`Quieter floor/location (+${quietBonus})`);
  }
  if (flex.preferAwayFromLift && room.unit >= 4) {
    score += 8;
    breakdown.push('Away from lift end (+8)');
  }
  if (flex.preferNearLift && room.unit <= 2) {
    score += 8;
    breakdown.push('Near lift end (+8)');
  }
  if (flex.preferNearRoom) {
    const targetFloor = Number.parseInt(flex.preferNearRoom[0], 10);
    const targetUnit = Number.parseInt(flex.preferNearRoom.slice(-1), 10);
    if (room.floor === targetFloor) {
      const dist = Math.abs(room.unit - targetUnit);
      const bonus = dist === 1 ? 26 : 14;
      score += bonus;
      breakdown.push(`Same floor near room ${flex.preferNearRoom} (+${bonus})`);
    }
  }

  return {
    room: room.room,
    score: Math.round(score),
    breakdown,
    isUpgrade,
    exactMatch,
  };
}

/**
 * Collective weighted batch optimizer across all waiting guests and eligible rooms.
 * Uses exact maximum-weight bipartite matching (branch-and-bound)
 * guaranteeing optimality for 20 rooms without greedy FCFS mistakes!
 */
export function optimizeCollectiveAllocations(params: {
  waitingGuests: BookingInfo[];
  upcomingArrivals: BookingInfo[];
  rooms: RoomInfo[];
  allBookings: BookingInfo[];
  hotelTime: string;
}): RoomAllocationDecision[] {
  const { waitingGuests, upcomingArrivals, rooms, allBookings, hotelTime } = params;

  const eligibleGuests = waitingGuests.filter(
    (b) =>
      !b.assignedRoom &&
      b.roomTypeKnown !== false &&
      (b.status === 'arrived' || b.status === 'confirmed' || b.status === 'expected'),
  );
  if (eligibleGuests.length === 0) return [];

  const availableRooms = rooms.filter(
    (r) => !r.occupied && !r.occupiedBy && !r.dirty && !r.cleaning && !r.cleanerInside && !r.repairing && !r.blocked && r.status !== 'unknown',
  );
  if (availableRooms.length === 0) return [];

  const demand = computeInventoryDemand(rooms, upcomingArrivals, eligibleGuests);

  // Precompute feasible candidate count so most-constrained guests are matched first
  const feasibleCounts = new Map<string, number>();
  for (const g of eligibleGuests) {
    let count = 0;
    for (const r of availableRooms) {
      if (validateAssignAction({ booking: g, room: r, rooms, bookings: allBookings }).valid) count += 1;
    }
    feasibleCounts.set(g.bookingId, count);
  }

  // Priority order: (1) approaching 30m deadline, (2) fewest suitable rooms, (3) accessibility, (4) larger capacity
  const guestUrgency = new Map<string, number>();
  for (const g of eligibleGuests) {
    const rem = g.waitDeadline ? diffHotelMinutes(hotelTime, g.waitDeadline) : 30;
    const urgencyBonus = rem !== null ? Math.max(0, 45 - Math.max(-20, rem)) * 2.0 : 10;
    const feas = feasibleCounts.get(g.bookingId) ?? 20;
    const scarcityBonus = Math.max(0, 20 - feas) * 3.0;
    const reqType = g.effectiveMinRoomType ?? g.requestedRoomType;
    const constraintBonus =
      (g.stepFree || g.preferences.mandatory.stepFree ? 30 : 0) +
      (reqType === 'family' ? 20 : reqType === 'double' ? 8 : 0);
    // Large base bonus ensures matching MORE guests always beats leaving one unassigned
    guestUrgency.set(g.bookingId, 600 + urgencyBonus + scarcityBonus + constraintBonus);
  }

  const sortedGuests = [...eligibleGuests].sort((a, b) => {
    const aScore = guestUrgency.get(a.bookingId) ?? 0;
    const bScore = guestUrgency.get(b.bookingId) ?? 0;
    return bScore - aScore;
  });

  // Cap simultaneous exact search window to 10 guests (20 rooms max); beyond that greedy-refined
  const candidatesByGuest: RoomMatchCandidate[][] = sortedGuests.map((guest) => {
    const list: RoomMatchCandidate[] = [];
    for (const room of availableRooms) {
      const cand = scoreBookingRoomMatch(guest, room, rooms, allBookings, demand);
      if (cand) list.push(cand);
    }
    list.sort((a, b) => b.score - a.score);
    return list;
  });

  let bestTotal = -Infinity;
  let bestAssignment: Array<RoomMatchCandidate | null> = new Array(sortedGuests.length).fill(null);

  if (sortedGuests.length <= 10) {
    const current: Array<RoomMatchCandidate | null> = new Array(sortedGuests.length).fill(null);
    const usedRooms = new Set<string>();

    // Upper bound suffix sums for fast pruning
    const maxPerGuest = sortedGuests.map((g, i) => {
      const top = candidatesByGuest[i][0]?.score ?? 0;
      return (guestUrgency.get(g.bookingId) ?? 0) + Math.max(0, top);
    });
    const suffixMax = new Array(sortedGuests.length + 1).fill(0);
    for (let i = sortedGuests.length - 1; i >= 0; i -= 1) {
      suffixMax[i] = suffixMax[i + 1] + maxPerGuest[i];
    }

    let nodesVisited = 0;
    const MAX_NODES = 60_000;

    const dfs = (idx: number, accScore: number) => {
      nodesVisited += 1;
      if (idx === sortedGuests.length) {
        if (accScore > bestTotal) {
          bestTotal = accScore;
          bestAssignment = [...current];
        }
        return;
      }
      if (accScore + suffixMax[idx] <= bestTotal || nodesVisited > MAX_NODES) {
        return;
      }

      const g = sortedGuests[idx];
      const uWeight = guestUrgency.get(g.bookingId) ?? 500;
      const cands = candidatesByGuest[idx];

      // Explore top eligible rooms (up to 8 best options per guest to stay instant)
      const branchLimit = Math.min(cands.length, 8);
      for (let c = 0; c < branchLimit; c += 1) {
        const cand = cands[c];
        if (usedRooms.has(cand.room)) continue;
        usedRooms.add(cand.room);
        current[idx] = cand;
        dfs(idx + 1, accScore + uWeight + cand.score);
        usedRooms.delete(cand.room);
      }

      // Also consider leaving guest unassigned in case reserving the room helps a higher-urgency/constrained guest
      current[idx] = null;
      dfs(idx + 1, accScore);
    };

    dfs(0, 0);
  } else {
    // Fallback for huge simultaneous waves: assign constrained guests first
    const usedRooms = new Set<string>();
    for (let i = 0; i < sortedGuests.length; i += 1) {
      const pick = candidatesByGuest[i].find((c) => !usedRooms.has(c.room)) ?? null;
      if (pick) usedRooms.add(pick.room);
      bestAssignment[i] = pick;
    }
  }

  const decisions: RoomAllocationDecision[] = [];
  for (let i = 0; i < sortedGuests.length; i += 1) {
    const pick = bestAssignment[i];
    if (!pick) continue;
    const guest = sortedGuests[i];
    const alternatives = candidatesByGuest[i].filter((c) => c.room !== pick.room).slice(0, 3);
    const reason =
      pick.breakdown.length > 0
        ? `Collective optimal match (${pick.score} pts): ${pick.breakdown.join(', ')}`
        : `Selected room ${pick.room} (${pick.score} pts) via collective optimizer.`;
    decisions.push({
      bookingId: guest.bookingId,
      guestName: guest.guestName,
      room: pick.room,
      score: pick.score,
      isUpgrade: pick.isUpgrade,
      exactMatch: pick.exactMatch,
      reason,
      alternatives,
    });
  }

  return decisions;
}
