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
 * Uses maximum-cardinality minimum-cost flow over every eligible room.
 * Among maximum-cardinality matchings, maximizes urgency and preference score.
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

  // Unit-capacity network: source -> guest -> eligible room -> sink.
  // Shortest augmenting paths include residual (reverse) edges, so later guests
  // can displace earlier tentative matches without moving any real occupant.
  // Unlike the old top-eight DFS, every eligible room is considered.
  type Edge = { to: number; reverse: number; capacity: number; cost: number };
  const source = 0;
  const guestStart = 1;
  const roomStart = guestStart + sortedGuests.length;
  const sink = roomStart + availableRooms.length;
  const graph: Edge[][] = Array.from({ length: sink + 1 }, () => []);
  const addEdge = (from: number, to: number, capacity: number, cost: number): Edge => {
    const forward = { to, reverse: graph[to].length, capacity, cost };
    graph[from].push(forward);
    graph[to].push({ to: from, reverse: graph[from].length - 1, capacity: 0, cost: -cost });
    return forward;
  };
  const roomIndices = new Map(availableRooms.map((room, i) => [room.room, roomStart + i]));
  for (const node of roomIndices.values()) addEdge(node, sink, 1, 0);
  const assignmentEdges: Array<Array<{ candidate: RoomMatchCandidate; edge: Edge }>> = [];
  for (let i = 0; i < sortedGuests.length; i += 1) {
    const guestNode = guestStart + i;
    addEdge(source, guestNode, 1, 0);
    assignmentEdges.push(candidatesByGuest[i].map((candidate) => ({
      candidate,
      edge: addEdge(
        guestNode,
        roomIndices.get(candidate.room)!,
        1,
        -((guestUrgency.get(sortedGuests[i].bookingId) ?? 0) + candidate.score),
      ),
    })));
  }
  // With only twenty rooms, at most twenty augmentations are possible.
  for (let flow = 0; flow < availableRooms.length; flow += 1) {
    const dist = new Array<number>(graph.length).fill(Infinity);
    const previousNode = new Array<number>(graph.length).fill(-1);
    const previousEdge = new Array<number>(graph.length).fill(-1);
    dist[source] = 0;
    // Bellman-Ford handles negative costs and the residual network.
    for (let pass = 0; pass < graph.length - 1; pass += 1) {
      let changed = false;
      for (let from = 0; from < graph.length; from += 1) {
        if (!Number.isFinite(dist[from])) continue;
        for (let index = 0; index < graph[from].length; index += 1) {
          const edge = graph[from][index];
          if (edge.capacity <= 0) continue;
          const next = dist[from] + edge.cost;
          if (next < dist[edge.to]) {
            dist[edge.to] = next;
            previousNode[edge.to] = from;
            previousEdge[edge.to] = index;
            changed = true;
          }
        }
      }
      if (!changed) break;
    }
    if (previousNode[sink] < 0) break;
    for (let node = sink; node !== source; node = previousNode[node]) {
      const from = previousNode[node];
      const edge = graph[from][previousEdge[node]];
      edge.capacity -= 1;
      graph[node][edge.reverse].capacity += 1;
    }
  }
  const bestAssignment = assignmentEdges.map((edges) =>
    edges.find(({ edge }) => edge.capacity === 0)?.candidate ?? null,
  );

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
