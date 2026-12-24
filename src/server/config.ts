import 'dotenv/config';
import { HOTEL_CONSTANTS } from '../shared/types.ts';

export interface ServerConfig {
  hotelApiKey: string;
  hotelApiBaseUrl: string;
  geminiApiKey: string;
  port: number;
  rateLimitRps: number;
  requestTimeoutMs: number;
  geminiTimeoutMs: number;
  logDir: string;
}

function normalizeSecretEnv(raw: string | undefined, stripBearer = false): string {
  let val = (raw ?? '').trim();
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  }
  if (stripBearer) {
    val = val.replace(/^Bearer\s+/i, '').trim();
  }
  return val;
}

export function loadConfig(): ServerConfig {
  const rawBaseUrl = (process.env.HOTEL_API_BASE_URL || HOTEL_CONSTANTS.BASE_URL_DEFAULT).trim();
  const hotelApiBaseUrl = rawBaseUrl.replace(/\/+$/, '');
  const rawRps = Number.parseFloat(process.env.HOTEL_RATE_LIMIT_RPS || String(HOTEL_CONSTANTS.DEFAULT_RPS));
  const rateLimitRps = Number.isFinite(rawRps)
    ? Math.min(Math.max(rawRps, 0.5), HOTEL_CONSTANTS.MAX_SAFE_RPS)
    : HOTEL_CONSTANTS.DEFAULT_RPS;

  const rawPort = Number.parseInt(process.env.PORT || '3000', 10);
  const port = Number.isFinite(rawPort) && rawPort > 0 && rawPort < 65536 ? rawPort : 3000;

  return {
    hotelApiKey: normalizeSecretEnv(process.env.HOTEL_API_KEY, true),
    hotelApiBaseUrl,
    geminiApiKey: normalizeSecretEnv(process.env.GEMINI_API_KEY, false),
    port,
    rateLimitRps,
    requestTimeoutMs: 10_000,
    geminiTimeoutMs: 8_000,
    logDir: 'logs',
  };
}

/**
 * Redacts potential secrets from arbitrary error strings before logging or returning to UI.
 */
export function sanitizeErrorMessage(err: unknown, secrets: string[] = []): string {
  let msg = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  for (const s of secrets) {
    if (s && s.length >= 6) {
      msg = msg.split(s).join('[REDACTED]');
    }
  }
  // Redact any accidental Bearer tokens
  msg = msg.replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]');
  return msg;
}
