import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';

export function getDashboardAccess(port: number, hotelConfigured: boolean) {
  const publicDashboard = process.env.STAYPILOT_PUBLIC === 'true';
  const password = process.env.STAYPILOT_OPERATOR_PASSWORD ?? '';
  const localOrigins = new Set(['127.0.0.1', 'localhost'].map((host) => new URL(`http://${host}:${port}`).origin));
  let publicOrigin: string | undefined;
  if (publicDashboard) {
    const url = new URL(process.env.RENDER_EXTERNAL_URL || process.env.APP_URL || '');
    if (url.protocol !== 'https:' || url.username || url.password || password.length < 24) {
      throw new Error('Public dashboard requires an HTTPS APP_URL and a strong STAYPILOT_OPERATOR_PASSWORD.');
    }
    if (hotelConfigured) {
      throw new Error('Hosted live writes require coordination with local controllers. Keep the hosted dashboard free of live hotel credentials.');
    }
    publicOrigin = url.origin;
  }

  const digest = (value: string) => createHash('sha256').update(value).digest();
  const expected = digest(Buffer.from(`operator:${password}`, 'utf8').toString('base64'));

  const middleware: RequestHandler = (req, res, next) => {
    const hostOrigin = `http://${req.get('host') ?? ''}`;
    if (!publicDashboard && !localOrigins.has(hostOrigin)) {
      res.status(403).json({ ok: false, message: 'Use the local dashboard address.' });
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

    const origin = req.get('origin');
    if (req.method === 'POST' && (
      (origin && origin !== (publicOrigin ?? hostOrigin)) || req.get('sec-fetch-site') === 'cross-site'
    )) {
      res.status(403).json({ ok: false, message: 'Dashboard actions require a same-origin request.' });
      return;
    }
    next();
  };

  return { publicDashboard, host: publicDashboard ? '0.0.0.0' : '127.0.0.1', middleware };
}
