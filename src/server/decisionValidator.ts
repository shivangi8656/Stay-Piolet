import {
  ALLOWED_TOPICS,
  HOTEL_CONSTANTS,
  isRoomSizeSufficient,
  maxRoomType,
  type BookingInfo,
  type GuestMessage,
  type MessageTopic,
  type RoomInfo,
} from '../shared/types.ts';

export interface ValidationResult {
  valid: boolean;
  reason: string;
  sanitizedTopics?: MessageTopic[];
  enforcedEscalate?: boolean;
}

const SAFETY_PATTERNS = [
  /\bfire\b/i,
  /\bsmoke\b/i,
  /\bgas\s*leak\b/i,
  /\bsmell\s*(of\s*)?gas\b/i,
  /\bcarbon\s*monoxide\b/i,
  /\bspark(s|ing)?\b/i,
  /\belectric(al)?\s*(shock|hazard|smoke|burn)/i,
  /\bwater\s*leak.*\b(outlet|wire|socket|panel|floor)\b/i,
  /\bflood(ing|ed)?\b/i,
  /\block(ed)?\s*(out|in)\b/i,
  /\btrapped\b/i,
  /\binjur(y|ed|ies)\b/i,
  /\bbleed(ing)?\b/i,
  /\bfall(en|ing)?\b/i,
  /\bslip(ped)?\b/i,
  /\bmedical\b/i,
  /\bambulance\b/i,
  /\bemergency\b/i,
  /\bpolice\b/i,
  /\bthreat(en|ening)?\b/i,
  /\bharass(ed|ment|ing)?\b/i,
  /\bunsafe\b/i,
  /\bbroken\s*(glass|lock|window|door)\b/i,
  /\bdoor\s*(won't|will not|doesn't|cannot|can't)\s*lock\b/i,
  /\bno\s*power\b.*\b(stair|dark|emergency)\b/i,
  /\balarm\b/i,
  /\bchest\s*pain\b/i,
  /\ballerg(y|ic)\b/i,
  /\bbug(s)?\b|\bbed\s*bug/i,
  /\bmold\b|\bmould\b/i,
  /\bchemical\b/i,
  /\bweapon\b/i,
  /\bintruder\b/i,
  /\bstranger\b/i,
  // Multilingual safety cues (ES/FR/DE/IT/PT/ZH)
  /\b(fuego|incendio|humo|fuga de gas|emergencia|peligro|herid[oa]|polic[ií]a|ambulancia)\b/i,
  /\b(incendie|fum[ée]e|fuite de gaz|urgence|danger|bless[ée]|secours)\b/i,
  /\b(feuer|brand|rauch|gasleck|notfall|gefahr|verletzt|krankenwagen|polizei)\b/i,
  /\b(fuoco|fumo|fuga di gas|emergenza|pericolo|ferit[oa]|incendio)\b/i,
  /\b(fogo|fuma[çc]a|vazamento de g[áa]s|emerg[êe]ncia|perigo)\b/i,
  /(着火|火灾|烟雾|煤气泄漏|燃气泄漏|漏电|紧急|危险|受伤|救护车|报警|困在)/,
];

const REFUND_PATTERNS = [
  /\brefund\b/i,
  /\bmoney\s*back\b/i,
  /\bcompensat(e|ion)\b/i,
  /\breimburs(e|ement)\b/i,
  /\bchargeback\b/i,
  /\bfull\s*credit\b/i,
  /\bwaive\s*(the\s*)?(fee|charge|night|bill)\b/i,
  /\bdiscount\b/i,
  /\bpartial\s*refund\b/i,
  /\breduced\s*rate\b/i,
  /\bfree\s*night\b/i,
  // Multilingual refund/compensation cues (ES/FR/DE/IT/PT/ZH)
  /\b(reembolso|devoluci[oó]n|compensaci[oó]n|descuento)\b/i,
  /\b(remboursement|rembourser|d[ée]dommagement|r[ée]duction)\b/i,
  /\b(erstattung|r[üu]ckerstattung|entsch[äa]digung|rabatt)\b/i,
  /\b(rimborso|risarcimento|sconto)\b/i,
  /\b(reembolso|indeniza[çc][ãa]o|desconto)\b/i,
  /(退款|退钱|赔偿|补偿|减免|打折)/,
];

const FORBIDDEN_PROMISE_PATTERNS = [
  /\bwe\s*(will|have|'ve|can)\s*(issue|give|process|grant|approve|send)\s*(you\s*)?(a\s*)?(full\s*|partial\s*)?(refund|compensation|reimbursement|free night|discount)/i,
  /\byour\s*refund\s*(has been|is)\s*(approved|processed|issued|on the way)/i,
  /\bwe\s*guarantee\s*(a\s*)?refund/i,
  /\brepair\s*(is|has been)\s*(completed|fixed|done|finished)\b/i,
  /\broom\s*(is|has been)\s*(already\s*)?(cleaned|repaired|fixed)\b/i,
];

export function detectSafetyRisk(text: string): boolean {
  return SAFETY_PATTERNS.some((rx) => rx.test(text));
}

export function detectRefundRequest(text: string): boolean {
  return REFUND_PATTERNS.some((rx) => rx.test(text));
}

export function containsForbiddenPromise(text: string): boolean {
  return FORBIDDEN_PROMISE_PATTERNS.some((rx) => rx.test(text));
}

/**
 * Validates room assignment immediately before calling POST /assign.
 */
export function validateAssignAction(params: {
  booking: BookingInfo | undefined;
  room: RoomInfo | undefined;
  rooms: RoomInfo[];
  bookings: BookingInfo[];
  allowRelocation?: boolean;
  allowReservedForNoticeId?: string;
}): ValidationResult {
  const { booking, room, rooms, bookings, allowRelocation = false, allowReservedForNoticeId } = params;
  if (!booking) {
    return { valid: false, reason: 'Booking does not exist in current hotel state.' };
  }
  if (!room) {
    return { valid: false, reason: 'Target room does not exist in current hotel inventory.' };
  }
  if (booking.status === 'cancelled' || booking.status === 'checked_out' || booking.status === 'left' || booking.status === 'no_show') {
    return { valid: false, reason: `Booking ${booking.bookingId} is ${booking.status} and cannot be assigned.` };
  }
  if (booking.roomTypeKnown === false) {
    return {
      valid: false,
      reason: `Booking ${booking.bookingId} room type is unknown; resolve booking data before assigning room ${room.room}.`,
    };
  }
  if (booking.assignedRoom && !allowRelocation) {
    return {
      valid: false,
      reason: `Booking ${booking.bookingId} is already assigned to room ${booking.assignedRoom}; avoiding unnecessary relocation.`,
    };
  }
  if (
    room.occupied ||
    (room.occupiedBy && room.occupiedBy !== booking.bookingId) ||
    (room.currentBookingId && room.currentBookingId !== booking.bookingId)
  ) {
    return { valid: false, reason: `Room ${room.room} is currently occupied${room.occupiedBy ? ` (${room.occupiedBy})` : ''}.` };
  }
  const otherBookingHoldsRoom = bookings.some(
    (b) =>
      b.bookingId !== booking.bookingId &&
      b.assignedRoom === room.room &&
      b.status !== 'cancelled' &&
      b.status !== 'checked_out' &&
      b.status !== 'left',
  );
  // A stale hourly booking report is not proof of a reservation when /rooms
  // verifies vacancy. A successful local assignment also marks physical occupancy.
  if (otherBookingHoldsRoom && !room.hasLiveData) {
    return { valid: false, reason: `Room ${room.room} is already reserved/assigned to another active booking.` };
  }
  if (room.status === 'unknown') {
    return { valid: false, reason: `Room ${room.room} has no verified live API status.` };
  }
  if (room.dirty) {
    return { valid: false, reason: `Room ${room.room} is dirty and must be cleaned before assignment.` };
  }
  if (room.cleaning || room.cleanerInside) {
    return { valid: false, reason: `Room ${room.room} is currently being cleaned.` };
  }
  if (room.repairing) {
    return { valid: false, reason: `Room ${room.room} is currently under maintenance repair.` };
  }
  if (room.reservedByNoticeId && room.reservedByNoticeId !== allowReservedForNoticeId) {
    return {
      valid: false,
      reason: `Room ${room.room} is reserved for active notice ${room.reservedByNoticeId}${room.reservedUntil ? ` until ${room.reservedUntil}` : ''}.`,
    };
  }
  if (room.blocked) {
    return { valid: false, reason: `Room ${room.room} is blocked${room.blockReason ? `: ${room.blockReason}` : ''}.` };
  }

  // HARD constraint: effectiveMinRoomType = max(booked room_type, mandatory comment minRoomType)
  const effectiveMinType = maxRoomType(
    booking.requestedRoomType,
    booking.effectiveMinRoomType ?? booking.preferences.mandatory.minRoomType,
  );
  const commentMinType = booking.preferences.mandatory.minRoomType;
  const requiredType = maxRoomType(effectiveMinType, commentMinType);

  if (!isRoomSizeSufficient(room.roomType, requiredType)) {
    const extraReason =
      requiredType !== booking.requestedRoomType
        ? ` (booked ${booking.requestedRoomType}, comment requires at least ${requiredType})`
        : '';
    return {
      valid: false,
      reason: `Room ${room.room} (${room.roomType}) is smaller than required ${requiredType}${extraReason}.`,
    };
  }
  if ((booking.stepFree || booking.preferences.mandatory.stepFree) && room.floor !== 1) {
    return {
      valid: false,
      reason: `Booking ${booking.bookingId} requires step_free access (Floor 1 only); room ${room.room} is on Floor ${room.floor}.`,
    };
  }
  if (booking.preferences.mandatory.requiredFloor && room.floor !== booking.preferences.mandatory.requiredFloor) {
    return {
      valid: false,
      reason: `Booking ${booking.bookingId} mandates Floor ${booking.preferences.mandatory.requiredFloor}; room ${room.room} is on Floor ${room.floor}.`,
    };
  }
  if (booking.preferences.mandatory.excludedFloors.includes(room.floor)) {
    return {
      valid: false,
      reason: `Floor ${room.floor} is excluded by booking ${booking.bookingId} mandatory constraint.`,
    };
  }
  if (booking.preferences.mandatory.excludedRooms.includes(room.room)) {
    return {
      valid: false,
      reason: `Room ${room.room} is excluded by booking ${booking.bookingId} mandatory constraint.`,
    };
  }
  if (!rooms.some((r) => r.room === room.room)) {
    return { valid: false, reason: `Room ${room.room} is not present in verified room list.` };
  }

  return { valid: true, reason: 'All assignment rules and room availability checks passed.' };
}

/**
 * Validates housekeeping dispatch immediately before calling POST /clean.
 */
export function validateCleanAction(params: {
  room: RoomInfo | undefined;
  activeCleanersCount: number;
  pendingCleanRooms: Set<string>;
  pendingAssignRooms?: Set<string>;
  forceClean?: boolean;
}): ValidationResult {
  const { room, activeCleanersCount, pendingCleanRooms, pendingAssignRooms, forceClean = false } = params;
  if (!room) {
    return { valid: false, reason: 'Target room does not exist.' };
  }
  if (room.occupied || room.occupiedBy || room.currentBookingId) {
    return {
      valid: false,
      reason: `Cannot send cleaner into occupied room ${room.room}${room.occupiedBy ? ` (${room.occupiedBy})` : ''}.`,
    };
  }
  if (pendingAssignRooms?.has(room.room)) {
    return {
      valid: false,
      reason: `Room ${room.room} has a pending assignment in flight; skipping clean to prevent race condition.`,
    };
  }
  if (room.cleaning || room.cleanerInside || pendingCleanRooms.has(room.room)) {
    return { valid: false, reason: `Cleaning job is already active or pending for room ${room.room}.` };
  }
  if (room.status === 'unknown') {
    return { valid: false, reason: `Room ${room.room} has no verified live API status.` };
  }
  if (!room.dirty && !forceClean) {
    return { valid: false, reason: `Room ${room.room} is already clean and does not require cleaning.` };
  }
  if (activeCleanersCount >= HOTEL_CONSTANTS.MAX_CLEANERS) {
    return {
      valid: false,
      reason: `All ${HOTEL_CONSTANTS.MAX_CLEANERS} cleaners are currently busy.`,
    };
  }
  if (room.blocked && !room.reservedByNoticeId && /unsafe|hazard|evacuat|no entry|closed/i.test(room.blockReason ?? '')) {
    return {
      valid: false,
      reason: `Room ${room.room} is restricted for safety: ${room.blockReason}.`,
    };
  }
  return { valid: true, reason: 'Cleaner available and room is unoccupied and eligible for cleaning.' };
}

/**
 * Validates maintenance dispatch immediately before calling POST /repair.
 */
export function validateRepairAction(params: {
  room: RoomInfo | undefined;
  activeRepairCount: number;
  pendingRepairRooms: Set<string>;
  forceRepair?: boolean;
}): ValidationResult {
  const { room, activeRepairCount, pendingRepairRooms, forceRepair = false } = params;
  if (!room) {
    return { valid: false, reason: 'Target room does not exist.' };
  }
  if (room.repairing || pendingRepairRooms.has(room.room)) {
    return { valid: false, reason: `Repair job is already active or pending for room ${room.room}.` };
  }
  if (activeRepairCount >= HOTEL_CONSTANTS.MAX_REPAIR_STAFF) {
    return {
      valid: false,
      reason: `The repair technician is currently busy (${HOTEL_CONSTANTS.MAX_REPAIR_STAFF}/${HOTEL_CONSTANTS.MAX_REPAIR_STAFF}).`,
    };
  }
  if (!room.needsRepair && !forceRepair) {
    return { valid: false, reason: `Room ${room.room} has no reported equipment issue requiring repair.` };
  }
  return { valid: true, reason: 'Repair technician available and no duplicate repair job exists.' };
}

/**
 * Validates guest reply immediately before calling POST /reply.
 * Strictly enforces:
 * - Reply only once per message
 * - Only allowed 8 topics
 * - Escalation true iff refund OR potential safety risk
 * - Never promise refunds/compensation or unconfirmed completed actions
 */
export function validateReplyAction(params: {
  message: GuestMessage | undefined;
  text: string;
  topics: string[];
  escalate: boolean;
}): ValidationResult {
  const { message, text, topics } = params;
  if (!message) {
    return { valid: false, reason: 'Message does not exist in hotel inbox.' };
  }
  if (message.replied) {
    return { valid: false, reason: `Message ${message.messageId} has already been answered (reply-once rule).` };
  }
  const cleanText = text.trim();
  if (!cleanText) {
    return { valid: false, reason: 'Reply text cannot be empty.' };
  }
  if (cleanText.length > 1200) {
    return { valid: false, reason: 'Reply text exceeds safe concise length limit (1200 characters).' };
  }
  if (containsForbiddenPromise(cleanText)) {
    return {
      valid: false,
      reason: 'Reply rejected because it appears to promise a refund/compensation or claim an unconfirmed action is complete.',
    };
  }

  const allowedSet = new Set<string>(ALLOWED_TOPICS);
  const sanitizedTopics: MessageTopic[] = Array.from(
    new Set(topics.filter((t): t is MessageTopic => allowedSet.has(t))),
  );

  // Enforce keyword-verified mandatory topics for safety and refund
  const textIsSafety = detectSafetyRisk(message.text) || message.isSafety;
  const textIsRefund = detectRefundRequest(message.text) || message.isRefund;

  if (textIsSafety && !sanitizedTopics.includes('safety')) {
    sanitizedTopics.push('safety');
  }
  if (textIsRefund && !sanitizedTopics.includes('refund')) {
    sanitizedTopics.push('refund');
  }
  if (sanitizedTopics.length === 0) {
    sanitizedTopics.push('question');
  }

  // Strict assessment escalation rule: ONLY refund or safety escalates!
  const enforcedEscalate = sanitizedTopics.includes('refund') || sanitizedTopics.includes('safety');

  return {
    valid: true,
    reason: enforcedEscalate
      ? `Validated single reply with mandatory escalation (${sanitizedTopics.filter((t) => t === 'refund' || t === 'safety').join(', ')}).`
      : 'Validated single non-escalated reply with allowed topics.',
    sanitizedTopics,
    enforcedEscalate,
  };
}
