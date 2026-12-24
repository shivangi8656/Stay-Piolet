import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { parsePreferencesDeterministic } from './preferenceParser.ts';

type Metadata = Record<string, unknown>;

export interface HotelObservation {
  method: 'GET' | 'POST';
  endpoint: string;
  status: number;
  latencyMs: number;
  request?: Metadata;
  response: unknown;
}

const WRAPPERS = new Set(['data', 'report', 'booking_report', 'items', 'rows', 'results', 'events', 'bookings', 'rooms', 'booking', 'payload', 'changes', 'updated_fields', 'changed', 'old', 'new', 'new_value', 'to']);
const BOOKING_IDS = new Set(['booking_id', 'bookingId', 'occupied_by', 'current_booking_id', 'id']);
const ROOM_TYPES = new Set(['room_type', 'booked_room_type', 'requested_room_type', 'roomType', 'category', 'type']);
const WRITABLE_FIELDS = new Set(['clean', 'dirty', 'cleaner_inside', 'occupied', 'repairing', 'blocked', 'step_free', 'accessible', 'running', 'finished', 'has_more']);
const NUMBER_FIELDS = new Set(['floor', 'children', 'guests', 'party_size', 'nights', 'total', 'count', 'page', 'pages']);
const TIME_FIELDS = new Set(['hotel_time', 'report_time', 'occurred_at', 'arrival_time', 'checkout_due', 'wait_deadline', 'time']);
const CODE_FIELDS = new Set(['room', 'room_number', 'assigned_room']);
const CURSOR_FIELDS = new Set(['event_id', 'seq', 'cursor', 'next', 'next_cursor']);
const SAFE_LABEL = /^(?:single|double|family|arrived|confirmed|cancelled|checked_in|checked_out|no_show|left|active|running|finished|idle|(?:guest|booking|cleaning|repair|message)\.[a-z_]{1,25}|notice)$/;
const AUDITED_ENDPOINTS = new Set(['/status', '/rooms', '/bookings', '/events', '/assign']);

export function getRuntimeCommit(): string {
  const valid = (value: string | undefined) => /^[a-f0-9]{40}$/i.test(value ?? '');
  const deployedCommit = process.env.RENDER_GIT_COMMIT;
  if (valid(deployedCommit)) return deployedCommit!;
  try {
    const commit = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      encoding: 'utf8', timeout: 1500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return valid(commit) ? commit : 'unknown';
  } catch {
    return 'unknown';
  }
}

function safeIdentifier(value: unknown): string | number | null | undefined {
  if (value === null || typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value !== 'string') return undefined;
  return /^(?:B\d{1,12}|\d{1,12})$/.test(value)
    ? value
    : `digest:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;
}

function sanitize(value: unknown, depth = 0): unknown {
  if (depth >= 8) return undefined;
  if (Array.isArray(value)) return value.slice(0, 250).map((item) => sanitize(item, depth + 1));
  if (!value || typeof value !== 'object') return undefined;
  const clean: Metadata = {};
  for (const [key, field] of Object.entries(value)) {
    if ((key === 'comment' || key === 'comments' || key === 'special_request') && typeof field === 'string') {
      const prefs = parsePreferencesDeterministic(field);
      clean.commentPresent = Boolean(field.trim());
      clean.commentConstraints = {
        exactFloor: prefs.mandatory.requiredFloor, excludedFloors: prefs.mandatory.excludedFloors,
        stepFree: prefs.mandatory.stepFree, minRoomType: prefs.mandatory.minRoomType,
      };
    } else if ((WRAPPERS.has(key) || ROOM_TYPES.has(key)) && field && typeof field === 'object') {
      clean[key] = sanitize(field, depth + 1);
    } else if (BOOKING_IDS.has(key) || CURSOR_FIELDS.has(key)) {
      clean[key] = safeIdentifier(field);
    } else if ((ROOM_TYPES.has(key) || key === 'status' || key === 'event_type') &&
      typeof field === 'string' && SAFE_LABEL.test(field)) {
      clean[key] = field;
    } else if (WRITABLE_FIELDS.has(key) && typeof field === 'boolean' ||
      NUMBER_FIELDS.has(key) && typeof field === 'number' && Number.isFinite(field) ||
      TIME_FIELDS.has(key) && typeof field === 'string' && /^(?:\d{2}:\d{2}(?::\d{2})?)$/.test(field) ||
      CODE_FIELDS.has(key) && (field === null || typeof field === 'string' && /^[1-4]0[1-5]$/.test(field))) {
      clean[key] = field;
    }
  }
  return clean;
}

/** Optional evidence capture using existing API requests. No credentials or free text are recorded. */
export function createPracticeEvidence(executionLogPath: string, commit: string) {
  const file = executionLogPath.replace(/\.jsonl$/, '-replay.jsonl');
  fs.appendFile(file, `${JSON.stringify({ kind: 'session', commit, at: new Date().toISOString() })}\n`, { mode: 0o600 }, () => {});
  let sequence = 0;
  return (observation: HotelObservation): void => {
    const [endpoint, query] = observation.endpoint.split('?');
    if (!AUDITED_ENDPOINTS.has(endpoint) || endpoint === '/status' && [409, 410].includes(observation.status)) return;
    const params = new URLSearchParams(query);
    const after = query && endpoint === '/events' ? safeIdentifier(params.get('after')) : undefined;
    const reportPage = query && endpoint === '/bookings' ? safeIdentifier(params.get('page')) : undefined;
    const data = observation.response;
    const schema = data && typeof data === 'object' && !Array.isArray(data)
      ? Object.keys(data).filter((key) => /^[a-z][a-z_]{0,23}$/.test(key) && !/(key|token|secret|password|auth)/.test(key)).slice(0, 32)
      : undefined;
    const record = {
      kind: 'http', sequence: ++sequence, at: new Date().toISOString(), method: observation.method,
      endpoint, after, reportPage, status: observation.status, latencyMs: observation.latencyMs,
      schema, request: sanitize(observation.request), response: sanitize(data),
    };
    fs.appendFile(file, `${JSON.stringify(record)}\n`, { mode: 0o600 }, () => {});
  };
}
