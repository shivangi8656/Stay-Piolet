import type { RawHotelEvent } from '../shared/types.ts';
import type { HotelApiClient } from './hotelApiClient.ts';

export interface EventPageResult {
  events: RawHotelEvent[];
  nextCursor: string | number;
  hasMore: boolean;
}

/**
 * Normalizes event envelopes from GET /events?after=<cursor>.
 */
export function extractEventPage(raw: unknown, currentCursor: string | number): EventPageResult {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const listCandidate = Array.isArray(raw)
    ? raw
    : Array.isArray(obj.events)
      ? obj.events
      : Array.isArray(obj.items)
        ? obj.items
        : Array.isArray(obj.data)
          ? obj.data
          : [];

  const events = listCandidate.filter((item): item is RawHotelEvent => Boolean(item && typeof item === 'object'));

  let nextCursor: string | number = currentCursor;
  if (obj.next !== undefined && obj.next !== null) {
    nextCursor = obj.next as string | number;
  } else if (obj.next_cursor !== undefined && obj.next_cursor !== null) {
    nextCursor = obj.next_cursor as string | number;
  } else if (obj.nextCursor !== undefined && obj.nextCursor !== null) {
    nextCursor = obj.nextCursor as string | number;
  } else if (obj.cursor !== undefined && obj.cursor !== null) {
    nextCursor = obj.cursor as string | number;
  } else if (events.length > 0) {
    const last = events[events.length - 1];
    const lastId = last.cursor ?? last.event_id ?? last.id ?? last.seq;
    if (lastId !== undefined && lastId !== null) {
      nextCursor = lastId;
    } else if (typeof currentCursor === 'number') {
      nextCursor = currentCursor + events.length;
    }
  }

  const explicitHasMore =
    typeof obj.has_more === 'boolean'
      ? obj.has_more
      : typeof obj.hasMore === 'boolean'
        ? obj.hasMore
        : undefined;

  const hasNextField = obj.next ?? obj.next_cursor ?? obj.nextCursor;
  const hasMore =
    explicitHasMore !== undefined
      ? explicitHasMore
      : Boolean(
          hasNextField !== undefined &&
            hasNextField !== null &&
            String(hasNextField) !== String(currentCursor) &&
            events.length >= 50,
        );

  return { events, nextCursor, hasMore };
}

/**
 * Cursor-based event synchronizer with pagination and deduplication.
 */
export class EventSyncEngine {
  private cursor: string | number = 0;
  private readonly seenKeys = new Set<string>();
  private eventsProcessed = 0;
  private duplicatesSkipped = 0;

  getCursor(): string | number {
    return this.cursor;
  }

  getStats(): { cursor: string | number; eventsProcessed: number; duplicatesSkipped: number } {
    return {
      cursor: this.cursor,
      eventsProcessed: this.eventsProcessed,
      duplicatesSkipped: this.duplicatesSkipped,
    };
  }

  reset(): void {
    this.cursor = 0;
    this.seenKeys.clear();
    this.eventsProcessed = 0;
    this.duplicatesSkipped = 0;
  }

  computeEventKey(event: RawHotelEvent): string {
    if (event.event_id !== undefined && event.event_id !== null) return `eid:${String(event.event_id)}`;
    if (event.id !== undefined && event.id !== null) return `id:${String(event.id)}`;
    if (event.seq !== undefined && event.seq !== null) return `seq:${String(event.seq)}`;
    if (event.cursor !== undefined && event.cursor !== null) return `cur:${String(event.cursor)}`;
    const type = event.type || event.event_type || 'unknown';
    const time = event.occurred_at || event.hotel_time || event.time || event.timestamp || '';
    const dataStr = JSON.stringify(event.data ?? event.payload ?? {});
    return `fp:${type}|${time}|${dataStr.slice(0, 240)}`;
  }

  /**
   * Fetches all available new events using cursor pagination (capped to 10 pages per tick to stay polite).
   */
  async pollNewEvents(api: HotelApiClient): Promise<{ newEvents: RawHotelEvent[]; duplicates: number; partialError?: string; partialFailure?: unknown }> {
    const newEvents: RawHotelEvent[] = [];
    let duplicates = 0;
    const maxPages = 10;

    for (let page = 0; page < maxPages; page += 1) {
      const prevCursor = this.cursor;
      let raw: unknown;
      try {
        raw = await api.getEvents(this.cursor);
      } catch (err) {
        // The preceding page is already deduplicated and its cursor committed.
        // Deliver it before retrying the failed page next cycle.
        if (newEvents.length > 0) return { newEvents, duplicates, partialError: 'A later event page failed; remaining pages will be retried.', partialFailure: err };
        throw err;
      }
      const parsed = extractEventPage(raw, this.cursor);

      for (const evt of parsed.events) {
        const key = this.computeEventKey(evt);
        if (this.seenKeys.has(key)) {
          duplicates += 1;
          this.duplicatesSkipped += 1;
          continue;
        }
        this.seenKeys.add(key);
        this.eventsProcessed += 1;
        newEvents.push(evt);
      }

      this.cursor = parsed.nextCursor;

      if (!parsed.hasMore || parsed.events.length === 0 || String(this.cursor) === String(prevCursor)) {
        break;
      }
    }

    return { newEvents, duplicates };
  }
}
