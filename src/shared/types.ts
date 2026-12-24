export const HOTEL_CONSTANTS = {
  BASE_URL_DEFAULT: 'https://ai-interview.azzurrohotels.com/api/hotel/v1',
  TOTAL_FLOORS: 4,
  ROOMS_PER_FLOOR: 5,
  TOTAL_ROOMS: 20,
  OPERATING_START_MINUTES: 6 * 60, // 06:00
  OPERATING_END_MINUTES: 22 * 60, // 22:00
  MAX_CLEANERS: 2,
  CLEAN_DURATION_MIN: 30,
  CLEAN_DEADLINE_MIN: 240, // 4 hotel hours
  MAX_REPAIR_STAFF: 1,
  REPAIR_DURATION_MIN: 45,
  REPAIR_DEADLINE_MIN: 120, // 2 hotel hours
  GUEST_WAIT_DEADLINE_MIN: 30, // 30 hotel minutes
  NORMAL_REPLY_DEADLINE_MIN: 120, // 2 hotel hours
  SAFETY_REPLY_DEADLINE_MIN: 30, // 30 hotel minutes
  MAX_SAFE_RPS: 4.5,
  DEFAULT_RPS: 4,
} as const;

export const ALLOWED_TOPICS = [
  'room_problem',
  'noise',
  'late_arrival',
  'early_checkin',
  'refund',
  'lost_property',
  'safety',
  'question',
] as const;

export type MessageTopic = (typeof ALLOWED_TOPICS)[number];

export type RoomType = 'single' | 'double' | 'family';

export const ROOM_TYPE_RANK: Record<RoomType, number> = {
  single: 1,
  double: 2,
  family: 3,
};

export type RoomStatus =
  | 'clean'
  | 'occupied'
  | 'dirty'
  | 'cleaning'
  | 'maintenance'
  | 'blocked'
  | 'unknown';

export type BookingStatus =
  | 'confirmed'
  | 'expected'
  | 'arrived'
  | 'checked_in'
  | 'checked_out'
  | 'cancelled'
  | 'no_show'
  | 'left'
  | 'unknown';

export type DecisionSource = 'rule' | 'gemini_validated' | 'gemini_fallback' | 'manual';

export type EngineMode = 'idle' | 'running' | 'paused' | 'finished' | 'error';

export type HotelEventType =
  | 'booking.created'
  | 'booking.changed'
  | 'booking.cancelled'
  | 'guest.arrived'
  | 'guest.checked_out'
  | 'message.received'
  | 'cleaning.finished'
  | 'repair.finished'
  | 'notice'
  | string;

export interface RawHotelEvent {
  id?: string | number;
  event_id?: string | number;
  cursor?: string | number;
  seq?: number;
  type: HotelEventType;
  event_type?: HotelEventType;
  hotel_time?: string;
  occurred_at?: string;
  time?: string;
  timestamp?: string;
  data?: Record<string, unknown>;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface RoomInfo {
  room: string;
  floor: number;
  unit: number;
  roomType: RoomType;
  status: RoomStatus;
  occupied: boolean;
  occupiedBy?: string;
  dirty: boolean;
  cleaning: boolean;
  cleanerInside?: boolean;
  repairing: boolean;
  needsRepair: boolean;
  stepFree: boolean;
  blocked: boolean;
  blockReason?: string;
  reservedByNoticeId?: string;
  reservedUntil?: string;
  issueDescription?: string;
  currentBookingId?: string;
  currentGuestName?: string;
  dirtySince?: string;
  cleanDeadline?: string;
  cleaningStartedAt?: string;
  cleaningEta?: string;
  repairReportedAt?: string;
  repairDeadline?: string;
  repairStartedAt?: string;
  repairEta?: string;
  hasLiveData?: boolean;
  lastSyncedAt?: string;
  raw?: Record<string, unknown>;
}

export interface ParsedPreferences {
  mandatory: {
    stepFree: boolean;
    minRoomType?: RoomType;
    requiredFloor?: number;
    excludedFloors: number[];
    excludedRooms: string[];
    notes: string[];
  };
  flexible: {
    preferredFloor?: number;
    preferHighFloor: boolean;
    preferLowFloor: boolean;
    preferQuiet: boolean;
    preferAwayFromLift: boolean;
    preferNearLift: boolean;
    preferNearRoom?: string;
    preferSameFloorAsBookingId?: string;
    notes: string[];
  };
  summary: string;
  source: DecisionSource;
  validated: boolean;
  unrecognizedComment?: boolean;
  needsReview?: boolean;
  rawComment: string;
}

export interface BookingInfo {
  bookingId: string;
  guestName: string;
  roomType: RoomType;
  requestedRoomType: RoomType;
  roomTypeKnown: boolean;
  effectiveMinRoomType: RoomType;
  guests?: number;
  stepFree: boolean;
  arrivalTime?: string;
  arrivedAt?: string;
  waitDeadline?: string;
  checkoutTime?: string;
  checkedOutAt?: string;
  assignedRoom?: string;
  status: BookingStatus;
  comment: string;
  preferences: ParsedPreferences;
  lastUpdatedAt?: string;
  lastSource: 'report' | 'event';
  raw?: Record<string, unknown>;
}

export interface MessageAnalysis {
  topics: MessageTopic[];
  escalate: boolean;
  isSafety: boolean;
  isRefund: boolean;
  mentionsBrokenEquipment: boolean;
  affectedRoom?: string;
  equipmentIssue?: string;
  suggestedReply: string;
  source: DecisionSource;
  reasoning: string;
}

export interface GuestMessage {
  messageId: string;
  bookingId?: string;
  guestName?: string;
  room?: string;
  text: string;
  receivedAt: string;
  deadline: string;
  topics: MessageTopic[];
  escalate: boolean;
  isSafety: boolean;
  isRefund: boolean;
  replied: boolean;
  replySentAt?: string;
  replyText?: string;
  replyTopics?: MessageTopic[];
  replyEscalate?: boolean;
  replySource?: DecisionSource;
  analysis?: MessageAnalysis;
  raw?: Record<string, unknown>;
}

export interface MaintenanceTicket {
  ticketId: string;
  room: string;
  issue: string;
  reportedAt: string;
  deadline: string;
  severity: 'safety' | 'high' | 'normal';
  status: 'pending' | 'in_progress' | 'completed' | 'blocked';
  startedAt?: string;
  eta?: string;
  completedAt?: string;
  sourceEventId?: string;
  sourceMessageId?: string;
}

export interface CleaningJob {
  jobId: string;
  room: string;
  startedAt: string;
  eta: string;
  deadline?: string;
  status: 'in_progress' | 'completed';
  completedAt?: string;
  reason: string;
}

export type NoticeRequiredState =
  | 'vacant'
  | 'clean_and_ready'
  | 'empty_floor'
  | 'reserved'
  | 'blocked'
  | 'repaired';

export interface NoticeRoomObjective {
  room: string;
  requiredStates: NoticeRequiredState[];
  satisfied: boolean;
  blocker?: string;
}

export interface IncidentActionStep {
  stepId: string;
  order: number;
  actionType: 'assign' | 'relocate' | 'clean' | 'repair' | 'reply' | 'restrict_room' | 'restrict_floor' | 'manual_alert';
  description: string;
  payload?: Record<string, unknown>;
  dependsOnStepId?: string;
  validated: boolean;
  validationMessage?: string;
  status: 'pending' | 'in_progress' | 'executed' | 'verified' | 'failed' | 'skipped' | 'needs_manual';
  executedAt?: string;
  resultMessage?: string;
}

export interface IncidentNotice {
  noticeId: string;
  text: string;
  receivedAt: string;
  occurredAt?: string;
  severity: 'critical' | 'warning' | 'info';
  affectedRooms: string[];
  affectedFloors: number[];
  affectedBookings: string[];
  restrictions: string[];
  prohibitedOperations: string[];
  requiredStates: NoticeRequiredState[];
  roomObjectives: NoticeRoomObjective[];
  deadline?: string;
  holdUntil?: string;
  holdDurationMinutes?: number;
  summary: string;
  planSource: DecisionSource;
  requiresManualIntervention: boolean;
  manualAlertReason?: string;
  latestFeasibleStart?: string;
  conditionsVerified: boolean;
  actions: IncidentActionStep[];
  status: 'active' | 'mitigating' | 'verified_hold' | 'resolved' | 'needs_manual';
}

export interface RoomMatchCandidate {
  room: string;
  score: number;
  breakdown: string[];
  isUpgrade: boolean;
  exactMatch: boolean;
}

export interface RoomAllocationDecision {
  bookingId: string;
  guestName: string;
  room: string;
  score: number;
  isUpgrade: boolean;
  exactMatch: boolean;
  reason: string;
  alternatives: RoomMatchCandidate[];
}

export interface PriorityTask {
  taskId: string;
  kind: 'reply_safety' | 'incident' | 'assign_guest' | 'repair' | 'clean' | 'reply_normal';
  priorityScore: number;
  title: string;
  reason: string;
  deadline?: string;
  remainingMinutes?: number;
  taskDurationMinutes?: number;
  deadlineSlackMinutes?: number;
  targetId: string;
  room?: string;
  bookingId?: string;
  messageId?: string;
  safetyCritical: boolean;
}

export interface AlertItem {
  alertId: string;
  severity: 'critical' | 'warning' | 'info';
  category: 'safety' | 'incident' | 'deadline' | 'capacity' | 'api' | 'config';
  title: string;
  detail: string;
  hotelTime?: string;
  targetRoom?: string;
  targetId?: string;
}

export interface ExecutionLogEntry {
  logId: string;
  wallTime: string;
  hotelTime: string;
  category: 'assign' | 'clean' | 'repair' | 'reply' | 'event' | 'incident' | 'reconcile' | 'validation' | 'engine' | 'api_error';
  action: string;
  source: DecisionSource | 'system';
  status: 'success' | 'rejected' | 'error' | 'info' | 'warning';
  reason: string;
  payloadSummary?: string;
  latencyMs?: number;
  endpoint?: string;
}

export type ConnectionState =
  | 'disconnected'
  | 'connected'
  | 'no_active_day'
  | 'day_finished'
  | 'auth_failed'
  | 'rate_limited'
  | 'backend_unavailable'
  | 'network_error';

export interface EndpointDiagnostic {
  endpoint: string;
  ok: boolean;
  statusCode?: number;
  latencyMs?: number;
  message?: string;
  checkedAt: string;
}

export interface ApiHealthStats {
  configured: boolean;
  geminiConfigured: boolean;
  connected: boolean;
  connectionState: ConnectionState;
  lastStatusCode?: number;
  baseUrl: string;
  lastSuccessAt?: string;
  lastError?: string;
  lastErrorAt?: string;
  totalRequests: number;
  failedRequests: number;
  retriedRequests: number;
  rateLimitedWaits: number;
  reconciliations: number;
  avgLatencyMs: number;
  currentRpsCap: number;
  endpointDiagnostics: EndpointDiagnostic[];
}

export interface OperationalSummary {
  hotelTime: string;
  dayStartedAt?: string;
  dayFinished: boolean;
  totalRooms: number;
  occupiedRooms: number;
  cleanAvailableRooms: number;
  dirtyRooms: number;
  cleaningRooms: number;
  repairRooms: number;
  blockedRooms: number;
  totalBookingsTracked: number;
  arrivalsWaiting: number;
  guestsAssigned: number;
  guestsAssignedOnTime: number;
  guestsMissedDeadline: number;
  upgradesGiven: number;
  stepFreeAssignedFloor1: number;
  cleanJobsStarted: number;
  cleanJobsCompleted: number;
  cleanJobsOnTime: number;
  cleanJobsOverdue: number;
  messagesReceived: number;
  messagesReplied: number;
  messagesRepliedOnTime: number;
  safetyMessages: number;
  safetyRepliedOnTime: number;
  refundEscalations: number;
  otherEscalations: number;
  repairsDispatched: number;
  repairsCompleted: number;
  repairsOnTime: number;
  noticesReceived: number;
  noticesHandled: number;
  duplicateActionsPrevented: number;
  validationRejections: number;
}

export interface HotelSnapshot {
  engineMode: EngineMode;
  runtimeCommit?: string;
  autoStartArmed: boolean;
  rulesOnly: boolean;
  hotelTime: string;
  runStatus: string;
  runDayFinished: boolean;
  eventCursor: string | number;
  lastEventPollAt?: string;
  lastReportSyncAt?: string;
  eventsProcessed: number;
  duplicatesSkipped: number;
  rooms: RoomInfo[];
  bookings: BookingInfo[];
  waitingQueue: BookingInfo[];
  upcomingArrivals: BookingInfo[];
  messages: GuestMessage[];
  maintenanceTickets: MaintenanceTicket[];
  activeCleaningJobs: CleaningJob[];
  completedCleaningJobs: CleaningJob[];
  activeRepairJob?: MaintenanceTicket;
  incidents: IncidentNotice[];
  priorityQueue: PriorityTask[];
  nextCriticalAction?: PriorityTask;
  recommendedAllocations: RoomAllocationDecision[];
  alerts: AlertItem[];
  recentLogs: ExecutionLogEntry[];
  apiHealth: ApiHealthStats;
  summary: OperationalSummary;
}

export function deriveRoomMeta(roomCode: string): { floor: number; unit: number; roomType: RoomType; stepFree: boolean } {
  const digits = String(roomCode).replace(/\D/g, '');
  const num = Number.parseInt(digits, 10);
  if (Number.isFinite(num) && digits.length >= 2) {
    const unit = num % 10;
    const floor = Math.floor(num / (digits.length === 2 ? 10 : 100));
    const roomType: RoomType = unit === 5 ? 'family' : unit === 3 || unit === 4 ? 'double' : 'single';
    return { floor, unit, roomType, stepFree: floor === 1 };
  }
  return { floor: 1, unit: 1, roomType: 'single', stepFree: true };
}

export function isRoomSizeSufficient(candidate: RoomType, required: RoomType): boolean {
  return ROOM_TYPE_RANK[candidate] >= ROOM_TYPE_RANK[required];
}

export function maxRoomType(a: RoomType, b?: RoomType): RoomType {
  if (!b) return a;
  return ROOM_TYPE_RANK[b] > ROOM_TYPE_RANK[a] ? b : a;
}

/**
 * Strictly parses a room type string; returns undefined if missing or unrecognized
 * so booking ingestion never silently downgrades an unknown booking to 'single'.
 */
export function tryNormalizeRoomType(value: unknown): RoomType | undefined {
  if (value === undefined || value === null) return undefined;
  const s = String(value).toLowerCase().trim();
  if (!s) return undefined;
  if (/\b(fam|family|suite|quad|triple|four|4\s*guest|3\s*guest)\b/.test(s) || s === '3') return 'family';
  if (/\b(doub|double|dbl|twin|queen|king|couple|2\s*guest)\b/.test(s) || s === '2') return 'double';
  if (/\b(sing|single|sgl|solo|standard\s*single|1\s*guest)\b/.test(s) || s === '1') return 'single';
  return undefined;
}

export function normalizeRoomType(value: unknown): RoomType {
  return tryNormalizeRoomType(value) ?? 'single';
}
