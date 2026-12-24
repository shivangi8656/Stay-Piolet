/**
 * Utilities for parsing, formatting, and comparing API-provided `hotel_time` values.
 * Supports "HH:MM", "HH:MM:SS", ISO timestamps, and numeric minutes since midnight.
 */

export function parseHotelTimeToMinutes(value: string | number | undefined | null): number | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  const str = String(value).trim();

  // Match HH:MM or HH:MM:SS
  const hhmm = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(str);
  if (hhmm) {
    const h = Number.parseInt(hhmm[1], 10);
    const m = Number.parseInt(hhmm[2], 10);
    const s = hhmm[3] ? Number.parseInt(hhmm[3], 10) : 0;
    if (h >= 0 && h <= 48 && m >= 0 && m < 60) {
      return h * 60 + m + s / 60;
    }
  }

  // Match ISO timestamp containing T HH:MM
  const isoMatch = /T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(str);
  if (isoMatch) {
    const h = Number.parseInt(isoMatch[1], 10);
    const m = Number.parseInt(isoMatch[2], 10);
    const s = isoMatch[3] ? Number.parseInt(isoMatch[3], 10) : 0;
    return h * 60 + m + s / 60;
  }

  // Match space-separated YYYY-MM-DD HH:MM
  const dtMatch = /\s(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(str);
  if (dtMatch) {
    const h = Number.parseInt(dtMatch[1], 10);
    const m = Number.parseInt(dtMatch[2], 10);
    const s = dtMatch[3] ? Number.parseInt(dtMatch[3], 10) : 0;
    return h * 60 + m + s / 60;
  }

  return null;
}

export function formatMinutesAsHotelTime(totalMinutes: number): string {
  const clamped = Math.max(0, Math.round(totalMinutes));
  const h = Math.floor(clamped / 60) % 24;
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function addHotelMinutes(baseTime: string | undefined, minutesToAdd: number): string | undefined {
  const base = parseHotelTimeToMinutes(baseTime);
  if (base === null) return undefined;
  return formatMinutesAsHotelTime(base + minutesToAdd);
}

/**
 * Returns minutes from `fromTime` to `toTime` (positive if `toTime` is later).
 */
export function diffHotelMinutes(fromTime: string | undefined, toTime: string | undefined): number | null {
  const a = parseHotelTimeToMinutes(fromTime);
  const b = parseHotelTimeToMinutes(toTime);
  if (a === null || b === null) return null;
  return b - a;
}

export function formatDurationCompact(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) return '—';
  const sign = minutes < 0 ? '-' : '';
  const abs = Math.round(Math.abs(minutes));
  if (abs < 60) return `${sign}${abs}m`;
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return m === 0 ? `${sign}${h}h` : `${sign}${h}h ${m}m`;
}

export function normalizeHotelTimeDisplay(value: string | undefined | null): string {
  const parsed = parseHotelTimeToMinutes(value);
  if (parsed === null) return value ? String(value) : '--:--';
  return formatMinutesAsHotelTime(parsed);
}
