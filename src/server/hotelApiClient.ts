import {
  ALLOWED_TOPICS,
  HOTEL_CONSTANTS,
  type ApiHealthStats,
  type ConnectionState,
  type EndpointDiagnostic,
  type MessageTopic,
} from '../shared/types.ts';
import { sanitizeErrorMessage, type ServerConfig } from './config.ts';
import type { HotelObservation } from './practiceEvidence.ts';

function extractReadableError(rawText: string, statusText: string, secrets: string[]): string {
  const trimmed = rawText.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const msg = parsed.error ?? parsed.message ?? parsed.detail;
      if (typeof msg === 'string' && msg.trim()) {
        return sanitizeErrorMessage(msg.trim(), secrets);
      }
    } catch {
      // Plain text error response
    }
    return sanitizeErrorMessage(trimmed.slice(0, 300), secrets);
  }
  return statusText || 'Unknown error';
}

function classifyConnectionError(statusCode: number | undefined, message: string, method?: 'GET' | 'POST'): ConnectionState {
  if (statusCode === 401 || statusCode === 403) return 'auth_failed';
  if (statusCode === 429) return 'rate_limited';
  if (
    statusCode === 410 ||
    /hotel day is over|day has ended|day is finished|run (has )?ended|session (has )?ended/i.test(message)
  ) {
    return 'day_finished';
  }
  if (/no hotel day is running|no active (hotel )?day|start one on your interview page|no run is active/i.test(message)) {
    return 'no_active_day';
  }
  if (
    statusCode === 409 &&
    method !== 'POST' &&
    !/already has a reply|already assigned|occupied|dirty|clean|repair|busy|too small|step[- ]?free|not found|invalid/i.test(message)
  ) {
    return 'no_active_day';
  }
  if (statusCode === 409 && method === 'POST') {
    return 'connected';
  }
  if (statusCode !== undefined && statusCode >= 500) {
    return 'backend_unavailable';
  }
  if (statusCode === undefined) {
    return 'network_error';
  }
  return 'disconnected';
}

export class HotelApiError extends Error {
  statusCode?: number;
  isTimeout: boolean;
  isRateLimit: boolean;
  isUncertain: boolean;
  connectionState: ConnectionState;
  endpoint: string;
  bodyText?: string;

  constructor(
    message: string,
    opts: {
      statusCode?: number;
      isTimeout?: boolean;
      isRateLimit?: boolean;
      isUncertain?: boolean;
      connectionState?: ConnectionState;
      endpoint: string;
      bodyText?: string;
    },
  ) {
    super(message);
    this.name = 'HotelApiError';
    this.statusCode = opts.statusCode;
    this.isTimeout = Boolean(opts.isTimeout);
    this.isRateLimit = Boolean(opts.isRateLimit);
    this.isUncertain = Boolean(opts.isUncertain);
    this.connectionState = opts.connectionState ?? classifyConnectionError(opts.statusCode, message);
    this.endpoint = opts.endpoint;
    this.bodyText = opts.bodyText;
  }
}

export interface ReplyPayload {
  message_id: string | number;
  text: string;
  topics: MessageTopic[];
  escalate: boolean;
}

export interface FetchLike {
  (url: string, init?: RequestInit): Promise<Response>;
}

/**
 * Global FIFO rolling-window rate limiter strictly capping outbound requests
 * at <= maxPerWindow requests per 1000ms (default 4 req/s, safely below 5 req/s API limit).
 * Shared across all automated and manual API requests.
 */
class SharedRateLimiter {
  private readonly maxPerSecond: number;
  private readonly minIntervalMs: number;
  private readonly timestamps: number[] = [];
  private queue: Promise<void> = Promise.resolve();
  waits = 0;

  constructor(rps: number) {
    const safeRps = Math.min(Math.max(rps, 0.5), 4);
    this.maxPerSecond = Math.max(1, Math.floor(safeRps));
    this.minIntervalMs = Math.ceil(1000 / safeRps);
  }

  get rpsCap(): number {
    return Number((1000 / this.minIntervalMs).toFixed(2));
  }

  async schedule<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.queue;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });

    await prev;
    try {
      while (true) {
        const now = Date.now();
        // Drop timestamps older than the 1000ms rolling window
        while (this.timestamps.length > 0 && now - this.timestamps[0] >= 1000) {
          this.timestamps.shift();
        }
        let waitMs = 0;
        if (this.timestamps.length >= this.maxPerSecond) {
          waitMs = Math.max(waitMs, 1000 - (now - this.timestamps[0]) + 5);
        }
        if (this.timestamps.length > 0) {
          const sinceLast = now - this.timestamps[this.timestamps.length - 1];
          if (sinceLast < this.minIntervalMs) {
            waitMs = Math.max(waitMs, this.minIntervalMs - sinceLast);
          }
        }
        if (waitMs <= 0) {
          this.timestamps.push(now);
          break;
        }
        this.waits += 1;
        await sleep(waitMs);
      }
      return await fn();
    } finally {
      release();
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface HotelApiClientOptions {
  baseUrl: string;
  apiKey: string;
  geminiConfigured?: boolean;
  rps?: number;
  timeoutMs?: number;
  maxRetries?: number;
  fetchFn?: FetchLike;
}

/**
 * Centralized Azzurro Hotels REST API client.
 * Integrates strictly the 8 documented endpoints:
 *   GET  /status
 *   GET  /rooms
 *   GET  /bookings
 *   GET  /events?after=0
 *   POST /assign
 *   POST /clean
 *   POST /repair
 *   POST /reply
 */
export class HotelApiClient {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly limiter: SharedRateLimiter;
  private readonly fetchFn: FetchLike;
  private observer?: (observation: HotelObservation) => void;
  private readonly geminiConfigured: boolean;

  private totalRequests = 0;
  private failedRequests = 0;
  private retriedRequests = 0;
  private reconciliations = 0;
  private latencySumMs = 0;
  private latencyCount = 0;
  private connected = false;
  private writeGuard?: () => number | undefined;
  private connectionState: ConnectionState = 'disconnected';
  private lastStatusCode?: number;
  private lastSuccessAt?: string;
  private lastError?: string;
  private lastErrorAt?: string;
  private readonly endpointDiagnostics = new Map<string, EndpointDiagnostic>();

  constructor(opts: HotelApiClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.apiKey = opts.apiKey;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
    this.maxRetries = opts.maxRetries ?? 2;
    this.limiter = new SharedRateLimiter(opts.rps ?? HOTEL_CONSTANTS.DEFAULT_RPS);
    this.fetchFn = opts.fetchFn ?? fetch;
    this.geminiConfigured = Boolean(opts.geminiConfigured);
    if (!this.apiKey) {
      this.connectionState = 'auth_failed';
      this.lastError = 'HOTEL_API_KEY is not configured on the server.';
    }
  }

  static fromConfig(config: ServerConfig, fetchFn?: FetchLike): HotelApiClient {
    return new HotelApiClient({
      baseUrl: config.hotelApiBaseUrl,
      apiKey: config.hotelApiKey,
      geminiConfigured: Boolean(config.geminiApiKey),
      rps: config.rateLimitRps,
      timeoutMs: config.requestTimeoutMs,
      fetchFn,
    });
  }

  observeResponses(observer: (observation: HotelObservation) => void): void {
    this.observer = observer;
  }

  get isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  recordReconciliation(): void {
    this.reconciliations += 1;
  }

  setWriteGuard(guard: () => number | undefined): void {
    this.writeGuard = guard;
  }

  recordInactiveDay(state: 'no_active_day' | 'day_finished', statusCode?: number): void {
    this.connected = true;
    this.connectionState = state;
    if (statusCode !== undefined) this.lastStatusCode = statusCode;
    this.lastError = undefined;
    this.lastErrorAt = undefined;
  }

  getHealthStats(): ApiHealthStats {
    return {
      configured: this.isConfigured,
      geminiConfigured: this.geminiConfigured,
      connected: this.connected,
      connectionState: this.isConfigured ? this.connectionState : 'auth_failed',
      lastStatusCode: this.lastStatusCode,
      baseUrl: this.baseUrl,
      lastSuccessAt: this.lastSuccessAt,
      lastError: this.lastError,
      lastErrorAt: this.lastErrorAt,
      totalRequests: this.totalRequests,
      failedRequests: this.failedRequests,
      retriedRequests: this.retriedRequests,
      rateLimitedWaits: this.limiter.waits,
      reconciliations: this.reconciliations,
      avgLatencyMs: this.latencyCount > 0 ? Math.round(this.latencySumMs / this.latencyCount) : 0,
      currentRpsCap: this.limiter.rpsCap,
      endpointDiagnostics: Array.from(this.endpointDiagnostics.values()),
    };
  }

  private recordDiagnostic(endpoint: string, diag: Omit<EndpointDiagnostic, 'endpoint' | 'checkedAt'>): void {
    this.endpointDiagnostics.set(endpoint, {
      endpoint,
      checkedAt: new Date().toISOString(),
      ...diag,
    });
  }

  async getStatus(): Promise<unknown> {
    return this.request('GET', '/status');
  }

  async getRooms(): Promise<unknown> {
    return this.request('GET', '/rooms');
  }

  async getBookings(bounded = false, page?: number): Promise<unknown> {
    const endpoint = page === undefined ? '/bookings' : `/bookings?page=${page}`;
    return this.request('GET', endpoint, undefined, bounded
      ? { maxAttempts: 1, timeoutMs: Math.min(this.timeoutMs, 2_500) }
      : undefined);
  }

  async getEvents(after: string | number = 0): Promise<unknown> {
    const safeCursor = encodeURIComponent(String(after ?? 0));
    return this.request('GET', `/events?after=${safeCursor}`);
  }

  async assignRoom(bookingId: string, room: string): Promise<{ data: unknown; latencyMs: number }> {
    const cleanBookingId = String(bookingId ?? '').trim();
    const cleanRoom = String(room ?? '').trim();
    if (!cleanBookingId) throw new Error('assignRoom requires a non-empty booking_id.');
    if (!cleanRoom) throw new Error('assignRoom requires a non-empty room.');
    return this.postWithMetrics('/assign', { booking_id: cleanBookingId, room: cleanRoom });
  }

  async cleanRoom(room: string): Promise<{ data: unknown; latencyMs: number }> {
    const cleanRoom = String(room ?? '').trim();
    if (!cleanRoom) throw new Error('cleanRoom requires a non-empty room.');
    return this.postWithMetrics('/clean', { room: cleanRoom });
  }

  async repairRoom(room: string): Promise<{ data: unknown; latencyMs: number }> {
    const cleanRoom = String(room ?? '').trim();
    if (!cleanRoom) throw new Error('repairRoom requires a non-empty room.');
    return this.postWithMetrics('/repair', { room: cleanRoom });
  }

  async replyMessage(payload: ReplyPayload): Promise<{ data: unknown; latencyMs: number }> {
    const cleanId = String(payload.message_id ?? '').trim();
    const cleanText = String(payload.text ?? '').trim();
    if (!cleanId) throw new Error('replyMessage requires a non-empty message_id.');
    if (!cleanText) throw new Error('replyMessage requires non-empty reply text.');
    const allowedSet = new Set<string>(ALLOWED_TOPICS);
    const validTopics = Array.from(new Set(payload.topics.filter((t) => allowedSet.has(t))));
    if (validTopics.length === 0) {
      validTopics.push('question');
    }
    if (typeof payload.escalate !== 'boolean') {
      throw new Error('replyMessage requires a boolean escalate flag.');
    }
    return this.postWithMetrics('/reply', {
      message_id: payload.message_id,
      text: cleanText,
      topics: validTopics,
      escalate: payload.escalate,
    });
  }

  private async postWithMetrics(
    endpoint: string,
    body: Record<string, unknown>,
  ): Promise<{ data: unknown; latencyMs: number }> {
    const started = Date.now();
    // POST requests do NOT blindly retry on timeout so caller can reconcile hotel state first
    const data = await this.request('POST', endpoint, body, { retryOnTimeout: false });
    return { data, latencyMs: Date.now() - started };
  }

  private async request(
    method: 'GET' | 'POST',
    endpoint: string,
    body?: Record<string, unknown>,
    opts?: { retryOnTimeout?: boolean; maxAttempts?: number; timeoutMs?: number },
  ): Promise<unknown> {
    if (!this.isConfigured) {
      const msg = 'HOTEL_API_KEY is not configured on the server.';
      this.connected = false;
      this.connectionState = 'auth_failed';
      this.lastError = msg;
      this.lastErrorAt = new Date().toISOString();
      throw new HotelApiError(msg, { endpoint, connectionState: 'auth_failed' });
    }

    const writeSession = method === 'POST' ? this.writeGuard?.() : undefined;
    const url = `${this.baseUrl}${endpoint}`;
    const maxAttempts = opts?.maxAttempts ?? (method === 'GET' ? this.maxRetries + 1 : 2);
    const timeoutMs = opts?.timeoutMs ?? this.timeoutMs;
    const retryOnTimeout = opts?.retryOnTimeout ?? method === 'GET';

    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const result = await this.limiter.schedule(async () => {
          if (method === 'POST' && this.writeGuard &&
            (writeSession === undefined || writeSession !== this.writeGuard())) {
            throw new HotelApiError('The hotel day changed before dispatch.', { endpoint, connectionState: 'connected' });
          }
          this.totalRequests += 1;
          const started = Date.now();
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);

          try {
            const headers: Record<string, string> = {
              Authorization: `Bearer ${this.apiKey}`,
              Accept: 'application/json',
            };
            if (body !== undefined) {
              headers['Content-Type'] = 'application/json';
            }

            const response = await this.fetchFn(url, {
              method,
              headers,
              body: body !== undefined ? JSON.stringify(body) : undefined,
              signal: controller.signal,
            });

            const latency = Date.now() - started;
            this.latencySumMs += latency;
            this.latencyCount += 1;

            const text = await response.text();
            this.lastStatusCode = response.status;
            let decoded: unknown = {};
            if (text.trim()) {
              try {
                decoded = JSON.parse(text);
              } catch {
                decoded = { rawText: text };
              }
            }
            try {
              this.observer?.({ method, endpoint, status: response.status, latencyMs: latency, request: body, response: decoded });
            } catch {
              // Recording a trace cannot change the outcome of a hotel request.
            }
            if (!response.ok) {
              const readable = extractReadableError(text, response.statusText, [this.apiKey]);
              const connState = classifyConnectionError(response.status, readable, method);
              const inactive = connState === 'no_active_day' || connState === 'day_finished';
              this.recordDiagnostic(`${method} ${endpoint}`, {
                ok: inactive,
                statusCode: response.status,
                latencyMs: latency,
                message: inactive ? 'Connected — Waiting for hotel day to start' : readable,
              });
              throw new HotelApiError(
                `HTTP ${response.status} on ${method} ${endpoint}: ${readable}`,
                {
                  statusCode: response.status,
                  isRateLimit: response.status === 429,
                  isUncertain: method === 'POST' && response.status >= 500,
                  connectionState: connState,
                  endpoint,
                  bodyText: readable,
                },
              );
            }

            this.connected = true;
            this.connectionState = 'connected';
            this.lastError = undefined;
            this.lastSuccessAt = new Date().toISOString();
            this.recordDiagnostic(`${method} ${endpoint}`, {
              ok: true,
              statusCode: response.status,
              latencyMs: latency,
              message: 'OK',
            });

            return decoded;
          } catch (err) {
            if (err instanceof HotelApiError) throw err;
            try {
              this.observer?.({ method, endpoint, status: 0, latencyMs: Date.now() - started, request: body, response: undefined });
            } catch {
              // Recording a trace cannot change the outcome of a hotel request.
            }
            const isAbort = err instanceof Error && (err.name === 'AbortError' || /abort|timeout/i.test(err.message));
            const clean = sanitizeErrorMessage(err, [this.apiKey]);
            this.recordDiagnostic(`${method} ${endpoint}`, {
              ok: false,
              message: isAbort ? `Timed out after ${timeoutMs}ms` : clean,
            });
            throw new HotelApiError(
              isAbort ? `API ${method} ${endpoint} timed out after ${timeoutMs}ms` : `API ${method} ${endpoint} network error: ${clean}`,
              {
                isTimeout: isAbort,
                isUncertain: method === 'POST',
                connectionState: 'network_error',
                endpoint,
              },
            );
          } finally {
            clearTimeout(timer);
          }
        });
        return result;
      } catch (err) {
        lastErr = err;
        const apiErr = err instanceof HotelApiError ? err : new HotelApiError(sanitizeErrorMessage(err, [this.apiKey]), { endpoint, isUncertain: method === 'POST' });
        // For POST: ONLY retry explicit HTTP 429 (rejected before executing). Never blindly retry timeout/5xx/network errors.
        const canRetryStatus =
          method === 'GET'
            ? apiErr.isRateLimit || (apiErr.statusCode !== undefined && apiErr.statusCode >= 500)
            : apiErr.isRateLimit;
        const canRetry =
          attempt < maxAttempts &&
          !apiErr.isUncertain &&
          (canRetryStatus || (apiErr.isTimeout && retryOnTimeout) || (!apiErr.statusCode && !apiErr.isTimeout && method === 'GET'));

        if (!canRetry) {
          if (apiErr.connectionState === 'no_active_day' || apiErr.connectionState === 'day_finished') {
            this.recordInactiveDay(apiErr.connectionState, apiErr.statusCode);
            throw apiErr;
          }
          this.failedRequests += 1;
          const isActionConflict409 =
            method === 'POST' && apiErr.statusCode === 409 && apiErr.connectionState === 'connected';
          if (isActionConflict409) {
            // Domain conflict (e.g. already replied, room occupied) proves the API is connected and active
            this.connected = true;
            this.connectionState = 'connected';
          } else {
            // API IS reachable on 409/410 (no active day / finished day), just not running an active day
            this.connected = false;
            this.connectionState = apiErr.connectionState;
          }
          this.lastStatusCode = apiErr.statusCode;
          this.lastError = apiErr.message;
          this.lastErrorAt = new Date().toISOString();
          throw apiErr;
        }

        this.retriedRequests += 1;
        const backoffMs = (apiErr.isRateLimit ? 900 : 350) * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 150);
        await sleep(backoffMs);
      }
    }

    throw lastErr;
  }
}
