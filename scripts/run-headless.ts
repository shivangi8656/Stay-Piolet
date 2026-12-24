/**
 * StayPilot — Standalone Headless CLI Runner
 * Runs the autonomous hotel controller directly from a terminal (Windows / macOS / Linux)
 * without opening a web browser.
 *
 * Usage:
 *   npm run cli
 *   npm run cli -- --rules-only
 *   npm run cli -- --check-only
 */
import { loadConfig } from '../src/server/config.ts';
import { reserveLocalHotelWriter } from '../src/server/localWriterLock.ts';
import { StayPilotController } from '../src/server/controllerEngine.ts';

const args = process.argv.slice(2);
const rulesOnly = args.includes('--rules-only');
const checkOnly = args.includes('--check-only');

const config = loadConfig();
const controller = new StayPilotController({
  config,
  rulesOnly,
  runLabel: 'staypilot-cli',
  persistLogs: true,
});

if (!controller.api.isConfigured) {
  console.error('[StayPilot CLI] HOTEL_API_KEY is missing. Copy .env.example to .env and add your key.');
  process.exit(1);
}

console.log('====================================================');
console.log(' StayPilot — Headless Autonomous Hotel Controller');
console.log('====================================================');
console.log(`Base URL      : ${config.hotelApiBaseUrl}`);
console.log(`Rate Limit    : ${config.rateLimitRps} req/s (strictly < 5 req/s)`);
console.log(`Intelligence  : ${rulesOnly ? 'Rules only' : controller.gemini.isAvailable ? 'Hybrid (Rules + Gemini)' : 'Rules fallback (GEMINI_API_KEY unset)'}`);
console.log(`Audit Log     : ${controller.logger.getLogFilePath() ?? 'memory only'}`);
console.log('----------------------------------------------------');

let lastSummaryLine = '';
const unsubscribe = controller.subscribe((snap) => {
  const s = snap.summary;
  const line = `[${snap.hotelTime}] mode=${snap.engineMode} events=${snap.eventsProcessed} waiting=${s.arrivalsWaiting} occ=${s.occupiedRooms}/20 dirty=${s.dirtyRooms} cln=${s.cleaningRooms}/2 rep=${s.repairRooms}/1 msg=${s.messagesReplied}/${s.messagesReceived} inc=${s.noticesReceived}`;
  if (line !== lastSummaryLine) {
    console.log(line);
    lastSummaryLine = line;
  }

  if (snap.engineMode === 'finished') {
    console.log('----------------------------------------------------');
    console.log('Hotel day finished. End-of-day operational summary:');
    console.log(JSON.stringify(s, null, 2));
    unsubscribe();
    process.exit(0);
  }
});

async function main() {
  if (checkOnly) {
    console.log('Performing read-only connectivity check...');
    const res = await controller.syncOnce();
    console.log(res.ok ? `OK: ${res.message}` : `FAILED: ${res.message}`);
    unsubscribe();
    process.exit(res.ok ? 0 : 1);
  }

  await reserveLocalHotelWriter();
  console.log('Starting autonomous monitoring loop (press Ctrl+C to stop)...');
  const started = controller.start();
  if (!started.ok) {
    console.error(`Failed to start: ${started.message}`);
    process.exit(1);
  }
}

const shutdown = () => {
  console.log('\nStopping StayPilot CLI...');
  controller.stop('CLI interrupted by user');
  const snap = controller.getSnapshot();
  console.log('Final snapshot summary:', JSON.stringify(snap.summary, null, 2));
  unsubscribe();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'StayPilot could not start.');
  unsubscribe();
  process.exitCode = 1;
});
