import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { MockHotelServer } from '../src/server/evaluation/mockHotelServer.ts';

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function waitForDashboard(url: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(500) })
      .then((response) => response.ok, () => false)) return;
    await delay(100);
  }
  throw new Error('Dashboard did not become healthy.');
}

test('built dashboard authenticates operators, streams state and syncs with a mock HTTP hotel', { timeout: 45_000 }, async (t) => {
  const mock = new MockHotelServer({ startTime: '09:17' });
  const mockFetch = mock.createFetch();
  const requests = new Set<string>();
  const hotel = createServer(async (req, res) => {
    requests.add(`${req.method} ${req.url?.split('?')[0]}`);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(name, value);
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const response = await mockFetch(`http://127.0.0.1${req.url}`, {
      method: req.method,
      headers,
      body: chunks.length ? Buffer.concat(chunks).toString() : undefined,
    });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  });
  const hotelPort = await listen(hotel);
  t.after(() => { hotel.closeAllConnections(); hotel.close(); });

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const password = 'test-only-operator-password';
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    PORT: String(port),
    STAYPILOT_PUBLIC: 'false',
    STAYPILOT_OPERATOR_PASSWORD: password,
    HOTEL_API_BASE_URL: `http://127.0.0.1:${hotelPort}/api/hotel/v1`,
    HOTEL_API_KEY: 'test-only-mock-hotel-key',
    GEMINI_API_KEY: '',
  };
  const child = spawn(process.execPath, ['server.ts'], { env, stdio: 'ignore' });
  t.after(() => { child.kill(); });
  await waitForDashboard(url);

  const authorization = `Basic ${Buffer.from(`operator:${password}`).toString('base64')}`;
  const headers = { authorization };
  const denied = await fetch(`${url}/api/control/start`, { method: 'POST' });
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get('www-authenticate') ?? '', /^Basic /);
  const crossOrigin = await fetch(`${url}/api/control/start`, {
    method: 'POST', headers: { ...headers, origin: 'https://other.example' },
  });
  assert.equal(crossOrigin.status, 403);

  const page = await fetch(url, { headers });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<div id="root"><\/div>/);

  const sync = await fetch(`${url}/api/control/sync`, { method: 'POST', headers });
  assert.equal(sync.status, 200);
  const body = await sync.json();
  assert.equal(body.snapshot.hotelTime, '09:17');
  assert.equal(body.snapshot.engineMode, 'idle');
  assert.deepEqual([...requests].sort(), ['bookings', 'events', 'rooms', 'status']
    .map((path) => `GET /api/hotel/v1/${path}`));
  assert.equal(mock.postCalls.length, 0);

  const stream = await fetch(`${url}/api/stream`, { headers, signal: AbortSignal.timeout(3000) });
  assert.match(stream.headers.get('content-type') ?? '', /^text\/event-stream/);
  assert.ok(stream.body);
  const reader = stream.body.getReader();
  const first = await reader.read();
  await reader.cancel();
  assert.match(new TextDecoder().decode(first.value), /"hotelTime":"09:17"/);

  const duplicate = spawn(process.execPath, ['server.ts'], {
    env: { ...env, PORT: String(await freePort()) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  t.after(() => { duplicate.kill(); });
  let errorLog = '';
  duplicate.stderr.setEncoding('utf8').on('data', (chunk: string) => { errorLog += chunk; });
  const [code] = await once(duplicate, 'close');
  assert.equal(code, 1);
  assert.match(errorLog, /live hotel writer lock/);

  // Alternate guest wording exercises the live HTTP and allocation path outside the Eval fixtures.
  mock.scheduleEvents([
    {
      at: '09:18', type: 'guest.arrived', data: {
        booking_id: 'integration-access', room_type: 'single',
        comment: 'My father uses a mobility scooter. Please prioritize a quiet room.',
      },
    },
    {
      at: '09:18', type: 'guest.arrived', data: {
        booking_id: 'integration-pair', room_type: 'single',
        comment: 'I am travelling with my plus-one and prefer a higher floor.',
      },
    },
  ]);
  mock.advanceTo('09:18');
  const mode = await fetch(`${url}/api/control/mode`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ rulesOnly: true }),
  });
  assert.equal(mode.status, 200);

  mock.inactiveDay409 = true;
  let waiting = false;
  for (let attempt = 0; attempt < 100 && !waiting; attempt += 1) {
    const current = await fetch(`${url}/api/state`, { headers }).then((response) => response.json());
    waiting = current.apiHealth.connectionState === 'no_active_day';
    if (!waiting) await delay(100);
  }
  assert.equal(waiting, true);
  assert.equal(mock.postCalls.length, 0);
  const armed = await fetch(`${url}/api/control/auto-start`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(armed.status, 200);
  assert.equal((await armed.json()).snapshot.autoStartArmed, true);
  mock.inactiveDay409 = false;
  for (let attempt = 0; attempt < 100 && mock.guestsAssigned < 2; attempt += 1) await delay(100);
  const stopped = await fetch(`${url}/api/control/stop`, { method: 'POST', headers });
  assert.equal(stopped.status, 200);
  assert.equal(mock.guestsAssigned, 2);
  const accessibleRoom = mock.bookings.get('integration-access')?.room ?? '';
  const pairRoom = mock.bookings.get('integration-pair')?.room ?? '';
  assert.equal(mock.rooms.get(accessibleRoom)?.floor, 1);
  assert.ok(['double', 'family'].includes(mock.rooms.get(pairRoom)?.roomType ?? ''));
  assert.deepEqual(mock.violations, []);
});
