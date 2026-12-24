/**
 * CLI runner for the strict isolated StayPilot assessment evaluation.
 * Usage: npx tsx scripts/run-eval.ts [--label="baseline"] [--mode=both|rules_only|hybrid_ai]
 */
import { runStayPilotEvaluation } from '../src/server/evaluation/evaluatorEngine.ts';
import type { EvalMode } from '../src/shared/evalTypes.ts';

async function main() {
  const args = process.argv.slice(2);
  const labelArg = args.find((a) => a.startsWith('--label='))?.slice(8);
  const modeArg = (args.find((a) => a.startsWith('--mode='))?.slice(7) ?? 'both') as EvalMode | 'both';

  const report = await runStayPilotEvaluation({
    mode: modeArg,
    label: labelArg ?? `CLI Evaluation (${modeArg})`,
    persist: true,
  });

  console.log(`\n=== STAYPILOT STRICT INTERNAL EVALUATION (${report.label}) ===`);
  console.log(`Estimated Total Score (${modeArg === 'rules_only' ? 'Rules Only' : 'Simulated Hybrid AI'}): ${report.estimatedTotalScore}/100 (Previous Official Practice: 47/100)`);
  if (report.hybridComparison) {
    console.log(`Hybrid AI vs Rules Only: ${report.hybridComparison.hybridAiScore}/100 vs ${report.hybridComparison.rulesOnlyScore}/100`);
  }
  console.log(`Tests: ${report.totalPassed} passed, ${report.totalFailed} failed | Invalid actions: ${report.totalInvalidActions} | Deadline violations: ${report.totalDeadlineViolations}`);
  console.log(`Duration: ${report.durationMs}ms\n`);

  console.log('Category Breakdown:');
  for (const c of report.categories) {
    console.log(`  - ${c.label.padEnd(28)} ${c.maxPoints > 0 ? `${c.score}/${c.maxPoints}` : 'GATE'}  (${c.passed}/${c.total} passed, ${c.failed} failed)`);
  }

  if (report.fullDayRuns.length > 0) {
    console.log('\n5 Full-Day Simulated Runs (06:00–22:00):');
    for (const d of report.fullDayRuns) {
      console.log(`  - Day ${d.dayIndex} [${d.profile}]: ${d.totalScore}/100 (served=${d.guestsServed}, left=${d.guestsLeft}, clean=${d.cleanCompleted}/${d.cleanCompleted + d.cleanMissed}, notices=${d.noticesPassed}/${d.noticesTotal}, invalid=${d.invalidActions})`);
    }
    console.log(`  Avg: ${report.averageFullDayScore} | Lowest: ${report.lowestFullDayScore} | Highest: ${report.highestFullDayScore}`);
  }

  if (report.failureTimeline.length > 0) {
    console.log(`\nFailures / Deductions (${report.failureTimeline.length}):`);
    for (const f of report.failureTimeline.slice(0, 30)) {
      console.log(`  [${f.category}] ${f.scenarioId} @ ${f.hotelTime}: ${f.summary} — ${f.reason} (${f.sourceLocation})`);
    }
  }

  if (args.includes('--ci') && (
    report.totalFailed > 0 ||
    report.totalInvalidActions > 0 ||
    report.totalDeadlineViolations > 0 ||
    report.estimatedTotalScore < 100 ||
    (report.hybridComparison?.rulesOnlyScore ?? 100) < 100 ||
    report.fullDayRuns.some((day) => day.totalScore < 100)
  )) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
