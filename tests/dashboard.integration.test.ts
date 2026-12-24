import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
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
    STAYPILOT_TRUST_PROXY: '',
    STAYPILOT_OPERATOR_PASSWORD: password,
    HOTEL_API_BASE_URL: `http://127.0.0.1:${hotelPort}/api/hotel/v1`,
    HOTEL_API_KEY: 'test-only-mock-hotel-key',
    GEMINI_API_KEY: '',
  };
  const child = spawn(process.execPath, ['server.ts'], { env, stdio: 'ignore' });
  t.after(() => { child.kill(); });
  await waitForDashboard(url);

  const authorization = `Basic ${Buffer.from(`operator:${password}`).toString('base64')}`;
  const headers = { authorization, origin: url, 'sec-fetch-site': 'same-origin' };
  const denied = await fetch(`${url}/api/control/start`, { method: 'POST' });
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get('www-authenticate') ?? '', /^Basic /);
  const crossOrigin = await fetch(`${url}/api/control/start`, {
    method: 'POST', headers: { ...headers, origin: 'https://other.example' },
  });
  assert.equal(crossOrigin.status, 403);

  const rejectedHeaders: Array<Record<string, string>> = [
    { origin: 'null' },
    { origin: url, 'sec-fetch-site': 'cross-site' },
    { origin: `http://localhost:${port}`, 'x-forwarded-host': `localhost:${port}`, 'x-forwarded-proto': 'http' },
    {},
  ];
  for (const untrusted of rejectedHeaders) {
    const response = await fetch(`${url}/api/control/start`, {
      method: 'POST', headers: { authorization, ...untrusted },
    });
    assert.equal(response.status, 403);
  }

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

  const alias = `http://localhost:${port}`;
  const started = await fetch(`${alias}/api/control/start`, {
    method: 'POST', headers: { authorization, origin: alias, 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(started.status, 200);
  assert.equal((await started.json()).snapshot.engineMode, 'running');
  const manuallyStopped = await fetch(`${url}/api/control/stop`, { method: 'POST', headers });
  assert.equal(manuallyStopped.status, 200);
  assert.equal((await manuallyStopped.json()).snapshot.engineMode, 'paused');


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


test('public dashboard accepts the configured HTTPS origin through a trusted Host-rewriting proxy', { timeout: 15_000 }, async (t) => {
  const port = await freePort();
  const backend = `http://127.0.0.1:${port}`;
  const origin = 'https://operator.example.test';
  const password = 'test-only-operator-password';
  const authorization = `Basic ${Buffer.from(`operator:${password}`).toString('base64')}`;
  const child = spawn(process.execPath, ['server.ts'], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      STAYPILOT_PUBLIC: 'true',
      STAYPILOT_TRUST_PROXY: '127.0.0.1',
      STAYPILOT_OPERATOR_PASSWORD: password,
      APP_URL: origin,
      RENDER_EXTERNAL_URL: 'https://platform.example.test',
      HOTEL_API_KEY: '',
      GEMINI_API_KEY: '',
    },
    stdio: 'ignore',
  });
  t.after(() => { child.kill(); });
  await waitForDashboard(backend);

  const proxy = createServer((incoming, response) => {
    const upstream = request(backend + incoming.url, {
      method: incoming.method,
      headers: {
        ...incoming.headers,
        host: `127.0.0.1:${port}`,
        'x-forwarded-host': 'operator.example.test:443',
        'x-forwarded-proto': 'https',
      },
    }, (result) => {
      response.writeHead(result.statusCode ?? 502, result.headers);
      result.pipe(response);
    });
    upstream.on('error', () => { response.writeHead(502).end(); });
    incoming.pipe(upstream);
  });
  const proxyPort = await listen(proxy);
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const url = `http://127.0.0.1:${proxyPort}`;

  const page = await fetch(url, { headers: { authorization } });
  assert.equal(page.status, 200);
  await page.text();

  const unauthenticated = await fetch(`${url}/api/control/stop`, {
    method: 'POST', headers: { origin },
  });
  assert.equal(unauthenticated.status, 401);
  const response = await fetch(`${url}/api/control/stop`, {
    method: 'POST', headers: { authorization, origin, 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).snapshot.engineMode, 'paused');

  for (const source of ['https://other.example.test', 'https://platform.example.test', 'http://operator.example.test']) {
    const rejected = await fetch(`${url}/api/control/stop`, {
      method: 'POST', headers: { authorization, origin: source },
    });
    assert.equal(rejected.status, 403);
  }

  const referrer = await fetch(`${url}/api/control/stop`, {
    method: 'POST', headers: { authorization, referer: origin + '/overview' },
  });
  assert.equal(referrer.status, 200);
  const ambiguousForwarding = await fetch(`${backend}/api/control/stop`, {
    method: 'POST', headers: {
      authorization, origin, 'x-forwarded-host': 'operator.example.test, other.example.test',
      'x-forwarded-proto': 'https',
    },
  });
  assert.equal(ambiguousForwarding.status, 403);
});


test('trusted loopback forwarding preserves the localhost origin and port', { timeout: 15_000 }, async (t) => {
  const port = await freePort();
  const backend = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.ts'], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      STAYPILOT_PUBLIC: 'false',
      STAYPILOT_TRUST_PROXY: '127.0.0.1',
      STAYPILOT_OPERATOR_PASSWORD: '',
      HOTEL_API_KEY: '',
      GEMINI_API_KEY: '',
    },
    stdio: 'ignore',
  });
  t.after(() => { child.kill(); });
  await waitForDashboard(backend);

  const origin = `http://localhost:${port}`;
  const headers = { origin, 'x-forwarded-host': `localhost:${port}`, 'x-forwarded-proto': 'http' };
  const response = await fetch(`${backend}/api/control/stop`, { method: 'POST', headers });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).snapshot.engineMode, 'paused');

  const wrongPort = await fetch(`${backend}/api/control/stop`, {
    method: 'POST', headers: { ...headers, 'x-forwarded-host': 'localhost' },
  });
  assert.equal(wrongPort.status, 403);
});
