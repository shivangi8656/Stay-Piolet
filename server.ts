import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './src/server/config.ts';
import { getDashboardAccess } from './src/server/operatorAccess.ts';
import { reserveLocalHotelWriter } from './src/server/localWriterLock.ts';
import { createPracticeEvidence, getRuntimeCommit } from './src/server/practiceEvidence.ts';
import { StayPilotController } from './src/server/controllerEngine.ts';
import { ALLOWED_TOPICS } from './src/shared/types.ts';
import type { EvalCategoryId, EvalMode } from './src/shared/evalTypes.ts';
import {
  loadEvaluationHistory,
  runStayPilotEvaluation,
} from './src/server/evaluation/evaluatorEngine.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const config = loadConfig();
const runtimeCommit = getRuntimeCommit();
const controller = new StayPilotController({ config, runLabel: 'staypilot-web', runtimeCommit });
const executionLog = controller.logger.getLogFilePath();
if (process.env.STAYPILOT_CAPTURE_REPLAY === 'true' && executionLog) {
  controller.api.observeResponses(createPracticeEvidence(executionLog, runtimeCommit));
}

const access = getDashboardAccess(config.port, controller.api.isConfigured);
const app = express();
app.disable('x-powered-by');
if (access.trustedProxies.length > 0) app.set('trust proxy', access.trustedProxies);
app.get('/healthz', (_req, res) => { res.json({ ok: true }); });
app.use(access.middleware);
app.use(express.json({ limit: '64kb' }));

// Security headers suitable for local execution and AI Studio iframe embedding
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

const allowedTopicsSet = new Set<string>(ALLOWED_TOPICS);

function isNonEmptyString(val: unknown, maxLen = 200): val is string {
  return typeof val === 'string' && val.trim().length > 0 && val.length <= maxLen;
}

// ===== Read State & Live SSE Stream =====

app.get('/api/state', (_req, res) => {
  res.json(controller.getSnapshot());
});

app.get('/api/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const send = (snapshot: unknown) => {
    try {
      res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
    } catch {
      // Ignore closed stream
    }
  };

  const unsubscribe = controller.subscribe(send);
  const heartbeat = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch {
      // Ignore
    }
  }, 15_000);

  req.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
});

app.get('/api/logs/export', (_req, res) => {
  const logs = controller.logger.getAll();
  const summary = controller.getSnapshot().summary;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', 'attachment; filename="staypilot-run-log.json"');
  res.send(JSON.stringify({ exportedAt: new Date().toISOString(), summary, logs }, null, 2));
});

// ===== Engine Control Endpoints =====

app.post('/api/control/start', (_req, res) => {
  const result = controller.start();
  res.status(result.ok ? 200 : 400).json({ ...result, snapshot: controller.getSnapshot() });
});

app.post('/api/control/auto-start', (req, res) => {
  if (typeof req.body?.enabled !== 'boolean') {
    res.status(400).json({ ok: false, message: 'enabled must be a boolean.' });
    return;
  }
  const result = controller.setAutoStart(req.body.enabled);
  res.status(result.ok ? 200 : 409).json({ ...result, snapshot: controller.getSnapshot() });
});

app.post('/api/control/stop', (_req, res) => {
  const result = controller.stop();
  res.json({ ...result, snapshot: controller.getSnapshot() });
});

app.post('/api/control/sync', async (_req, res) => {
  const result = await controller.syncOnce();
  const snapshot = controller.getSnapshot();
  const statusCode = result.ok
    ? 200
    : snapshot.apiHealth.connectionState === 'day_finished'
      ? 410
      : snapshot.apiHealth.connectionState === 'no_active_day'
        ? 409
        : snapshot.apiHealth.connectionState === 'auth_failed'
          ? 401
          : snapshot.apiHealth.connectionState === 'rate_limited'
            ? 429
            : snapshot.apiHealth.connectionState === 'backend_unavailable'
              ? 503
              : 502;
  res.status(statusCode).json({ ...result, snapshot });
});

app.post('/api/control/reset', (_req, res) => {
  const result = controller.resetSession();
  res.json({ ...result, snapshot: controller.getSnapshot() });
});

app.post('/api/control/mode', (req, res) => {
  if (typeof req.body?.rulesOnly !== 'boolean') {
    res.status(400).json({ ok: false, message: 'rulesOnly must be a boolean.' });
    return;
  }
  controller.setRulesOnly(req.body.rulesOnly);
  res.json({ ok: true, message: 'Updated engine intelligence mode.', snapshot: controller.getSnapshot() });
});

// ===== Validated Manual Intervention Endpoints (Shared Rate Limiter & Validator) =====

app.post('/api/actions/assign', async (req, res) => {
  const bookingId = req.body?.booking_id;
  const room = req.body?.room;
  const allowRelocation = req.body?.allowRelocation === true;
  if (!isNonEmptyString(bookingId, 80) || !isNonEmptyString(room, 16)) {
    res.status(400).json({ ok: false, message: 'Valid booking_id and room are required.' });
    return;
  }
  const result = await controller.performAssign(
    bookingId.trim(),
    room.trim(),
    'Manual operator assignment via dashboard',
    'manual',
    allowRelocation,
  );
  res.status(result.ok ? 200 : 400).json({ ...result, snapshot: controller.getSnapshot() });
});

app.post('/api/actions/clean', async (req, res) => {
  const room = req.body?.room;
  const forceClean = req.body?.force === true;
  if (!isNonEmptyString(room, 16)) {
    res.status(400).json({ ok: false, message: 'Valid room is required.' });
    return;
  }
  const result = await controller.performClean(
    room.trim(),
    'Manual operator housekeeping dispatch',
    'manual',
    forceClean,
  );
  res.status(result.ok ? 200 : 400).json({ ...result, snapshot: controller.getSnapshot() });
});

app.post('/api/actions/repair', async (req, res) => {
  const room = req.body?.room;
  const forceRepair = req.body?.force === true;
  if (!isNonEmptyString(room, 16)) {
    res.status(400).json({ ok: false, message: 'Valid room is required.' });
    return;
  }
  const result = await controller.performRepair(
    room.trim(),
    'Manual operator maintenance dispatch',
    'manual',
    undefined,
    forceRepair,
  );
  res.status(result.ok ? 200 : 400).json({ ...result, snapshot: controller.getSnapshot() });
});

app.post('/api/actions/reply', async (req, res) => {
  const messageId = req.body?.message_id;
  const text = req.body?.text;
  const topics = Array.isArray(req.body?.topics)
    ? req.body.topics.filter((t: unknown): t is string => typeof t === 'string' && allowedTopicsSet.has(t))
    : [];
  const escalate = req.body?.escalate === true;

  if (!isNonEmptyString(messageId, 80) || !isNonEmptyString(text, 1200)) {
    res.status(400).json({ ok: false, message: 'Valid message_id and reply text (max 1200 chars) are required.' });
    return;
  }
  const result = await controller.performReply(
    messageId.trim(),
    text.trim(),
    topics,
    escalate,
    'manual',
    'Manual operator reply via dashboard',
  );
  res.status(result.ok ? 200 : 400).json({ ...result, snapshot: controller.getSnapshot() });
});

app.post('/api/actions/block-room', (req, res) => {
  const room = req.body?.room;
  const blocked = req.body?.blocked;
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 200) : undefined;
  if (!isNonEmptyString(room, 16) || typeof blocked !== 'boolean') {
    res.status(400).json({ ok: false, message: 'Valid room and boolean blocked flag are required.' });
    return;
  }
  const result = controller.toggleRoomBlock(room.trim(), blocked, reason);
  res.status(result.ok ? 200 : 400).json({ ...result, snapshot: controller.getSnapshot() });
});

app.post('/api/incidents/:noticeId/resolve', (req, res) => {
  const noticeId = req.params.noticeId;
  if (!isNonEmptyString(noticeId, 100)) {
    res.status(400).json({ ok: false, message: 'Invalid notice ID.' });
    return;
  }
  const result = controller.resolveIncident(noticeId.trim());
  res.status(result.ok ? 200 : 404).json({ ...result, snapshot: controller.getSnapshot() });
});

// ===== Isolated Evaluation Lab Endpoints (Never touch live controller or credentials) =====

const VALID_EVAL_CATEGORIES = new Set<EvalCategoryId>([
  'room_allocation',
  'guest_comments',
  'cleaning',
  'messages_repairs',
  'unexpected_notice',
  'reliability',
]);

app.get('/api/eval/history', (_req, res) => {
  res.json({ ok: true, history: loadEvaluationHistory() });
});

app.post('/api/eval/run', async (req, res) => {
  const rawMode = req.body?.mode;
  const mode: EvalMode | 'both' =
    rawMode === 'rules_only' || rawMode === 'hybrid_ai' || rawMode === 'both' ? rawMode : 'both';
  const rawCat = req.body?.category;
  const category =
    typeof rawCat === 'string' && VALID_EVAL_CATEGORIES.has(rawCat as EvalCategoryId)
      ? (rawCat as EvalCategoryId)
      : undefined;
  const label = typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 80) : undefined;

  try {
    const report = await runStayPilotEvaluation({ mode, category, label, persist: true });
    res.json({ ok: true, report, history: loadEvaluationHistory() });
  } catch (err) {
    res.status(500).json({
      ok: false,
      message: err instanceof Error ? err.message : 'Evaluation run failed.',
    });
  }
});

app.get('/api/eval/export', (req, res) => {
  const history = loadEvaluationHistory();
  const runId = typeof req.query.runId === 'string' ? req.query.runId : undefined;
  const report = runId ? history.find((h) => h.runId === runId) : history[0];
  if (!report) {
    res.status(404).json({ ok: false, message: 'No evaluation report available to export.' });
    return;
  }
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="staypilot-eval-${report.runId}.json"`);
  res.send(JSON.stringify(report, null, 2));
});

// Return JSON 404 for unknown API paths
app.use('/api', (_req, res) => {
  res.status(404).json({ ok: false, message: 'API route not found.' });
});

// ===== Static / Vite Integration =====

async function startServer() {
  if (controller.api.isConfigured) await reserveLocalHotelWriter();
  const distDir = path.resolve(__dirname, 'dist');
  const isProd = process.env.NODE_ENV === 'production' && fs.existsSync(distDir);

  if (access.publicDashboard && !isProd) {
    throw new Error('Public dashboard requires a production build and NODE_ENV=production.');
  }
  if (isProd) {
    app.use(express.static(distDir));
    app.get(/.*/, (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  const server = app.listen(config.port, access.host, () => {
    console.log(`StayPilot server running on http://localhost:${config.port} (commit ${runtimeCommit})`);
    console.log(`Hotel API configured: ${controller.api.isConfigured ? 'yes' : 'no (set HOTEL_API_KEY in .env)'}`);
    console.log(`Rate limiter cap: ${controller.api.getHealthStats().currentRpsCap} req/s`);
    console.log(`Gemini hybrid intelligence: ${controller.gemini.isAvailable ? 'enabled' : 'fallback to deterministic rules'}`);
    controller.startMonitoring();
  });

  const shutdown = () => {
    controller.shutdown();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

void startServer().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'StayPilot could not start.');
  process.exitCode = 1;
});
