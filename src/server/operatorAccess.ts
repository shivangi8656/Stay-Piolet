import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { RequestHandler } from 'express';

function requestOrigin(protocol: string, authority: string | undefined): string | undefined {
  if ((protocol !== 'http' && protocol !== 'https') ||
    !authority || /[\s,\\/@?#]/.test(authority)) return undefined;
  try {
    return new URL(`${protocol}://${authority}`).origin;
  } catch {
    return undefined;
  }
}

function configuredOrigin(value: string): string | undefined {
  const match = /^(https?):\/\/([^/]+)\/?$/i.exec(value);
  return match ? requestOrigin(match[1].toLowerCase(), match[2]) : undefined;
}

function referrerOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.username || url.password ? undefined : requestOrigin(url.protocol.slice(0, -1), url.host);
  } catch {
    return undefined;
  }
}

export function getDashboardAccess(port: number, hotelConfigured: boolean) {
  const publicDashboard = process.env.STAYPILOT_PUBLIC === 'true';
  const password = process.env.STAYPILOT_OPERATOR_PASSWORD ?? '';
  const trustedProxies = (process.env.STAYPILOT_TRUST_PROXY ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  if (trustedProxies.some((value) => {
    if (value === 'loopback') return false;
    const [address, prefix, extra] = value.split('/');
    const family = isIP(address);
    return !family || extra !== undefined ||
      (prefix !== undefined && (!/^\d+$/.test(prefix) || Number(prefix) < 1 || Number(prefix) > (family === 4 ? 32 : 128)));
  })) {
    throw new Error('STAYPILOT_TRUST_PROXY must list proxy IP addresses, CIDR ranges, or loopback.');
  }

  const localOrigins = new Set(['127.0.0.1', 'localhost'].map((host) => new URL(`http://${host}:${port}`).origin));
  const publicOrigin = publicDashboard
    ? configuredOrigin(process.env.APP_URL?.trim() || process.env.RENDER_EXTERNAL_URL?.trim() || '')
    : undefined;
  if (publicDashboard) {
    if (!publicOrigin?.startsWith('https://') || password.length < 24) {
      throw new Error('Public dashboard requires an HTTPS APP_URL and a strong STAYPILOT_OPERATOR_PASSWORD.');
    }
    if (hotelConfigured) {
      throw new Error('Hosted live writes require coordination with local controllers. Keep the hosted dashboard free of live hotel credentials.');
    }
  }

  const digest = (value: string) => createHash('sha256').update(value).digest();
  const expected = digest(Buffer.from(`operator:${password}`, 'utf8').toString('base64'));

  const middleware: RequestHandler = (req, res, next) => {
    const trustProxy = req.app.get('trust proxy fn') as (address: string, hop: number) => boolean;
    const peer = req.socket.remoteAddress;
    const forwarded = Boolean(peer && trustProxy(peer, 0));
    const authority = (forwarded ? req.get('x-forwarded-host') : undefined) ?? req.get('host');
    // Public deployments pin their HTTPS origin. TLS can terminate at the
    // edge without making client-supplied forwarding headers authoritative.
    const protocol = (forwarded ? req.get('x-forwarded-proto') : undefined) ?? (publicOrigin ? 'https' : req.protocol);
    const target = requestOrigin(protocol, authority);
    if (!target || (publicOrigin ? target !== publicOrigin : !localOrigins.has(target))) {
      res.status(403).json({ ok: false, message: 'Use the configured dashboard address.' });
      return;
    }

    if (password) {
      const authorization = req.get('authorization') ?? '';
      const token = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(authorization)?.[1] ?? '';
      if (!timingSafeEqual(digest(token), expected)) {
        res.set('WWW-Authenticate', 'Basic realm="StayPilot operator", charset="UTF-8"');
        res.set('Cache-Control', 'no-store');
        res.status(401).json({ ok: false, message: 'Operator authentication required.' });
        return;
      }
    }

    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      const origin = req.get('origin');
      const referrer = req.get('referer');
      const fetchSite = req.get('sec-fetch-site');
      const sameOrigin = origin !== undefined
        ? configuredOrigin(origin) === target
        : referrer !== undefined
          ? referrerOrigin(referrer) === target
          : fetchSite === 'same-origin';
      if (!sameOrigin || fetchSite === 'cross-site') {
        res.status(403).json({ ok: false, message: 'Dashboard actions require a same-origin request.' });
        return;
      }
    }
    next();
  };

  return { publicDashboard, trustedProxies, host: publicDashboard ? '0.0.0.0' : '127.0.0.1', middleware };
}
