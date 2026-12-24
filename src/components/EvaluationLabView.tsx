import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FlaskConical,
  History,
  Play,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import type {
  EvalCategoryId,
  EvalMode,
  EvaluationReport,
} from '../shared/evalTypes.ts';
import { stayPilotApi } from '../lib/api.ts';

const CATEGORY_OPTIONS: Array<{ id: EvalCategoryId; label: string }> = [
  { id: 'room_allocation', label: 'Room Allocation (30)' },
  { id: 'guest_comments', label: 'Following Guest Comments (15)' },
  { id: 'cleaning', label: 'Cleaning Operations (10)' },
  { id: 'messages_repairs', label: 'Guest Messages & Repairs (20)' },
  { id: 'unexpected_notice', label: 'Unexpected Notice (25)' },
  { id: 'reliability', label: 'Production Reliability Gate' },
];

export function EvaluationLabView() {
  const [history, setHistory] = useState<EvaluationReport[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [mode, setMode] = useState<EvalMode | 'both'>('both');
  const [category, setCategory] = useState<EvalCategoryId>('room_allocation');
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(true);

  useEffect(() => {
    let active = true;
    stayPilotApi
      .getEvalHistory()
      .then((res) => {
        if (!active) return;
        const list = Array.isArray(res.history) ? res.history : [];
        setHistory(list);
        if (list.length > 0) setSelectedRunId(list[0].runId);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : 'Unable to load evaluation history.');
      })
      .finally(() => {
        if (active) setLoadingHistory(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const current = history.find((h) => h.runId === selectedRunId) ?? history[0] ?? null;

  const triggerEval = async (singleCategory?: EvalCategoryId) => {
    setRunning(true);
    setError(null);
    try {
      const label = singleCategory
        ? `Category: ${singleCategory}`
        : `Full Evaluation (${mode === 'both' ? 'Hybrid vs Rules' : mode === 'hybrid_ai' ? 'Hybrid AI' : 'Rules Only'})`;
      const res = await stayPilotApi.runEvaluation({ mode, category: singleCategory, label });
      if (!res.ok || !res.report) {
        setError(res.message ?? 'Evaluation run failed.');
        return;
      }
      const nextHistory = Array.isArray(res.history) ? res.history : [res.report, ...history];
      setHistory(nextHistory);
      setSelectedRunId(res.report.runId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to execute evaluation.');
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header & Controls */}
      <section className="rounded-lg border border-slate-200 bg-white p-5">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div>
            <div className="flex items-center gap-2">
              <FlaskConical className="h-5 w-5 text-[#1E3A5F]" aria-hidden="true" />
              <h1 className="font-display text-lg font-bold text-slate-900">
                StayPilot Evaluation Lab
              </h1>
            </div>
            <p className="mt-1 text-xs text-slate-600 max-w-2xl">
              Runs the real StayPilotController against an isolated in-memory mock hotel API matching
              the documented 8-endpoint contract. Never sends live POST requests, never touches your
              live session or HOTEL_API_KEY, and never consumes your official assessment attempt.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Evaluation intelligence mode"
              value={mode}
              onChange={(e) => setMode(e.target.value as EvalMode | 'both')}
              disabled={running}
              className="rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-[#1E3A5F] focus:outline-none"
            >
              <option value="both">Compare: Hybrid AI vs Rules</option>
              <option value="hybrid_ai">Hybrid AI (simulated stub)</option>
              <option value="rules_only">Rules Only</option>
            </select>

            <button
              type="button"
              disabled={running}
              onClick={() => void triggerEval(undefined)}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#1E3A5F] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#162d4b] disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              {running ? 'Running Evaluation...' : 'Run Full Evaluation'}
            </button>

            {current && (
              <a
                href={stayPilotApi.evalExportUrl(current.runId)}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                Export JSON
              </a>
            )}
          </div>
        </div>

        {/* Individual category runner */}
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-4">
          <span className="text-xs font-medium text-slate-600">Run single category:</span>
          <select
            aria-label="Category to evaluate"
            value={category}
            onChange={(e) => setCategory(e.target.value as EvalCategoryId)}
            disabled={running}
            className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-[#1E3A5F] focus:outline-none"
          >
            {CATEGORY_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={running}
            onClick={() => void triggerEval(category)}
            className="rounded-md border border-[#1E3A5F] bg-white px-3 py-1.5 text-xs font-semibold text-[#1E3A5F] hover:bg-slate-50 disabled:opacity-50"
          >
            Run Category
          </button>
          <span className="ml-auto text-[11px] font-medium text-slate-500">
            Previous Official Practice Score:{' '}
            <strong className="font-mono text-slate-800">47 / 100</strong>
          </span>
        </div>

        {error && (
          <div className="mt-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
            {error}
          </div>
        )}
      </section>

      {loadingHistory ? (
        <div className="rounded-lg border border-slate-200 bg-white p-8 text-center text-xs text-slate-500">
          Loading evaluation history...
        </div>
      ) : !current ? (
        <div className="rounded-lg border border-dashed border-slate-300 bg-white p-10 text-center">
          <FlaskConical className="mx-auto h-8 w-8 text-slate-300" aria-hidden="true" />
          <p className="mt-2 text-sm font-medium text-slate-700">No evaluation runs recorded yet</p>
          <p className="mt-1 text-xs text-slate-500">
            Click Run Full Evaluation above to execute all isolated test suites and 5 full-day
            simulated hotel days (06:00–22:00).
          </p>
        </div>
      ) : (
        <>
          {/* Summary KPIs */}
          <section className="grid grid-cols-2 lg:grid-cols-6 gap-3">
            <div className="rounded-lg border border-slate-200 bg-white p-4 col-span-2 lg:col-span-2">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Internal Estimated Score
              </div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="font-mono text-3xl font-bold text-[#1E3A5F] tabular-nums">
                  {current.selectedCategory
                    ? `${current.categories[0]?.score ?? 0}/${current.categories[0]?.maxPoints ?? 0}`
                    : `${current.estimatedTotalScore}/100`}
                </span>
                {!current.selectedCategory && (
                  <span className="text-xs font-medium text-slate-500">
                    vs 47/100 official practice
                  </span>
                )}
              </div>
              <div className="mt-1 text-[11px] text-slate-500">
                {current.label} · {current.durationMs}ms
              </div>
            </div>

            <div className="rounded-lg border border-slate-200 bg-white p-4">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Tests Passed
              </div>
              <div className="mt-1 font-mono text-2xl font-bold text-emerald-700 tabular-nums">
                {current.totalPassed}/{current.totalPassed + current.totalFailed}
              </div>
              <div className="mt-1 text-[11px] text-slate-500">{current.totalFailed} failed</div>
            </div>

            <div className="rounded-lg border border-slate-200 bg-white p-4">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Invalid Actions
              </div>
              <div
                className={`mt-1 font-mono text-2xl font-bold tabular-nums ${
                  current.totalInvalidActions === 0 ? 'text-emerald-700' : 'text-red-700'
                }`}
              >
                {current.totalInvalidActions}
              </div>
              <div className="mt-1 text-[11px] text-slate-500">Across eval &amp; full days</div>
            </div>

            <div className="rounded-lg border border-slate-200 bg-white p-4">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Deadline Violations
              </div>
              <div
                className={`mt-1 font-mono text-2xl font-bold tabular-nums ${
                  current.totalDeadlineViolations === 0 ? 'text-emerald-700' : 'text-amber-700'
                }`}
              >
                {current.totalDeadlineViolations}
              </div>
              <div className="mt-1 text-[11px] text-slate-500">SLA / hold misses</div>
            </div>

            <div className="rounded-lg border border-slate-200 bg-white p-4">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Notice Completion
              </div>
              <div className="mt-1 font-mono text-2xl font-bold text-slate-900 tabular-nums">
                {current.noticeCompletionRate}%
              </div>
              <div className="mt-1 text-[11px] text-slate-500">Authoritative hold verify</div>
            </div>
          </section>

          {/* Hybrid AI vs Rules Only Comparison */}
          {current.hybridComparison && (
            <section className="rounded-lg border border-slate-200 bg-white p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-display text-sm font-bold text-slate-900">
                  Hybrid AI vs Rules Only Comparison
                </h2>
                <div className="text-xs font-mono text-slate-700">
                  Hybrid AI: <strong>{current.hybridComparison.hybridAiScore}/100</strong> · Rules
                  Only: <strong>{current.hybridComparison.rulesOnlyScore}/100</strong>
                </div>
              </div>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-left text-slate-500">
                      <th className="py-2 pr-4 font-semibold">Category</th>
                      <th className="py-2 px-3 font-semibold text-right">Max</th>
                      <th className="py-2 px-3 font-semibold text-right">Rules Only</th>
                      <th className="py-2 px-3 font-semibold text-right">Hybrid AI</th>
                      <th className="py-2 pl-3 font-semibold text-right">Delta</th>
                    </tr>
                  </thead>
                  <tbody>
                    {current.hybridComparison.byCategory.map((row) => {
                      const delta = Math.round((row.hybridAi - row.rulesOnly) * 100) / 100;
                      return (
                        <tr key={row.category} className="border-b border-slate-100 last:border-0">
                          <td className="py-2 pr-4 font-medium text-slate-800">{row.label}</td>
                          <td className="py-2 px-3 text-right font-mono text-slate-500">
                            {row.maxPoints}
                          </td>
                          <td className="py-2 px-3 text-right font-mono text-slate-700">
                            {row.rulesOnly}
                          </td>
                          <td className="py-2 px-3 text-right font-mono font-semibold text-[#1E3A5F]">
                            {row.hybridAi}
                          </td>
                          <td
                            className={`py-2 pl-3 text-right font-mono font-medium ${
                              delta > 0
                                ? 'text-emerald-700'
                                : delta < 0
                                  ? 'text-red-700'
                                  : 'text-slate-400'
                            }`}
                          >
                            {delta > 0 ? `+${delta}` : delta}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* Category Breakdown */}
          <section className="rounded-lg border border-slate-200 bg-white p-5">
            <h2 className="font-display text-sm font-bold text-slate-900">
              Category Breakdown
            </h2>
            <p className="mt-1 text-[11px] text-slate-500">{current.scoringMethodology}</p>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-left text-slate-500">
                    <th className="py-2 pr-4 font-semibold">Category</th>
                    <th className="py-2 px-3 font-semibold text-right">Score</th>
                    <th className="py-2 px-3 font-semibold text-right">Passed</th>
                    <th className="py-2 px-3 font-semibold text-right">Failed</th>
                    <th className="py-2 px-3 font-semibold text-right">Deadlines Missed</th>
                    <th className="py-2 pl-3 font-semibold text-right">Invalid Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {current.categories.map((cat) => (
                    <tr key={cat.category} className="border-b border-slate-100 last:border-0">
                      <td className="py-2.5 pr-4">
                        <div className="font-semibold text-slate-900">{cat.label}</div>
                        <div className="text-[11px] text-slate-500">{cat.methodology}</div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-semibold text-[#1E3A5F] whitespace-nowrap">
                        {cat.maxPoints > 0 ? `${cat.score}/${cat.maxPoints}` : 'Gate'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono text-emerald-700">
                        {cat.passed}
                      </td>
                      <td
                        className={`py-2.5 px-3 text-right font-mono ${
                          cat.failed > 0 ? 'text-red-700 font-semibold' : 'text-slate-400'
                        }`}
                      >
                        {cat.failed}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono text-slate-700">
                        {cat.deadlineViolations}
                      </td>
                      <td className="py-2.5 pl-3 text-right font-mono text-slate-700">
                        {cat.invalidActions}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* 5 Full-Day Simulated Runs */}
          {current.fullDayRuns.length > 0 && (
            <section className="rounded-lg border border-slate-200 bg-white p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-display text-sm font-bold text-slate-900">
                  5 Randomized Full-Day Simulations (06:00–22:00)
                </h2>
                <div className="text-xs font-mono text-slate-700">
                  Avg: <strong>{current.averageFullDayScore}</strong> · Lowest:{' '}
                  <strong>{current.lowestFullDayScore}</strong> · Highest:{' '}
                  <strong>{current.highestFullDayScore}</strong>
                </div>
              </div>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-left text-slate-500">
                      <th className="py-2 pr-4 font-semibold">Day</th>
                      <th className="py-2 px-2 font-semibold text-right">Total</th>
                      <th className="py-2 px-2 font-semibold text-right">Alloc</th>
                      <th className="py-2 px-2 font-semibold text-right">Comm.</th>
                      <th className="py-2 px-2 font-semibold text-right">Clean</th>
                      <th className="py-2 px-2 font-semibold text-right">Msg/Rep</th>
                      <th className="py-2 px-2 font-semibold text-right">Notice</th>
                      <th className="py-2 px-2 font-semibold text-right">Served/Left</th>
                      <th className="py-2 pl-2 font-semibold text-right">Invalid</th>
                    </tr>
                  </thead>
                  <tbody>
                    {current.fullDayRuns.map((d) => (
                      <tr key={d.dayIndex} className="border-b border-slate-100 last:border-0">
                        <td className="py-2 pr-4">
                          <span className="font-semibold text-slate-900">Day {d.dayIndex}</span>{' '}
                          <span className="text-slate-500">{d.profile}</span>
                        </td>
                        <td className="py-2 px-2 text-right font-mono font-bold text-[#1E3A5F]">
                          {d.totalScore}
                        </td>
                        <td className="py-2 px-2 text-right font-mono text-slate-700">
                          {d.scoresByCategory.room_allocation}
                        </td>
                        <td className="py-2 px-2 text-right font-mono text-slate-700">
                          {d.scoresByCategory.guest_comments}
                        </td>
                        <td className="py-2 px-2 text-right font-mono text-slate-700">
                          {d.scoresByCategory.cleaning}
                        </td>
                        <td className="py-2 px-2 text-right font-mono text-slate-700">
                          {d.scoresByCategory.messages_repairs}
                        </td>
                        <td className="py-2 px-2 text-right font-mono text-slate-700">
                          {d.noticesPassed}/{d.noticesTotal}
                        </td>
                        <td className="py-2 px-2 text-right font-mono text-slate-700">
                          {d.guestsServed}/{d.guestsLeft}
                        </td>
                        <td
                          className={`py-2 pl-2 text-right font-mono ${
                            d.invalidActions === 0 ? 'text-emerald-700' : 'text-red-700 font-semibold'
                          }`}
                        >
                          {d.invalidActions}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* Failure Timeline & Recommended Fixes */}
          <section className="grid grid-cols-1 xl:grid-cols-2 gap-6">
            <div className="rounded-lg border border-slate-200 bg-white p-5">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 text-amber-600" aria-hidden="true" />
                <h2 className="font-display text-sm font-bold text-slate-900">
                  Failure Timeline &amp; Deductions ({current.failureTimeline.length})
                </h2>
              </div>
              {current.failureTimeline.length === 0 ? (
                <div className="mt-4 flex items-center gap-2 rounded-md border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-800">
                  <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                  Zero failures or deductions recorded in this isolated evaluation run.
                </div>
              ) : (
                <ul className="mt-3 max-h-80 overflow-y-auto divide-y divide-slate-100 text-xs">
                  {current.failureTimeline.map((f) => (
                    <li key={f.id} className="py-2.5 flex items-start gap-2">
                      <XCircle className="h-3.5 w-3.5 mt-0.5 text-red-600 shrink-0" aria-hidden="true" />
                      <div className="min-w-0">
                        <div className="font-semibold text-slate-900">
                          [{f.category}] {f.scenarioId} @ {f.hotelTime} — {f.summary}
                        </div>
                        <div className="text-slate-600">{f.reason}</div>
                        <div className="font-mono text-[11px] text-slate-400">
                          {f.sourceLocation} · -{f.pointsLost} pts ({f.severity})
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="rounded-lg border border-slate-200 bg-white p-5">
              <div className="flex items-center gap-2">
                <ShieldCheck className="h-4 w-4 text-[#1E3A5F]" aria-hidden="true" />
                <h2 className="font-display text-sm font-bold text-slate-900">
                  Recommended Fixes ({current.recommendedFixes.length})
                </h2>
              </div>
              {current.recommendedFixes.length === 0 ? (
                <p className="mt-4 text-xs text-slate-500">
                  No critical code fixes flagged by the latest simulation run.
                </p>
              ) : (
                <ul className="mt-3 divide-y divide-slate-100 text-xs">
                  {current.recommendedFixes.map((rec, i) => (
                    <li key={`${rec.category}-${i}`} className="py-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900">
                          [{rec.priority.toUpperCase()}] {rec.category}
                        </span>
                        <span className="font-mono text-[11px] text-slate-500">
                          ~{rec.potentialGain} pts
                        </span>
                      </div>
                      <div className="text-slate-600 mt-0.5">{rec.issue}</div>
                      <div className="font-mono text-[11px] text-slate-400">{rec.file}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>

          {/* Evaluation History */}
          <section className="rounded-lg border border-slate-200 bg-white p-5">
            <div className="flex items-center gap-2">
              <History className="h-4 w-4 text-slate-500" aria-hidden="true" />
              <h2 className="font-display text-sm font-bold text-slate-900">
                Evaluation History ({history.length})
              </h2>
            </div>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-left text-slate-500">
                    <th className="py-2 pr-4 font-semibold">Run</th>
                    <th className="py-2 px-3 font-semibold">Executed</th>
                    <th className="py-2 px-3 font-semibold text-right">Score</th>
                    <th className="py-2 px-3 font-semibold text-right">Pass/Fail</th>
                    <th className="py-2 pl-3 font-semibold text-right">Invalid</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((h) => {
                    const active = h.runId === current.runId;
                    return (
                      <tr
                        key={h.runId}
                        onClick={() => setSelectedRunId(h.runId)}
                        className={`cursor-pointer border-b border-slate-100 last:border-0 transition-colors ${
                          active ? 'bg-slate-50' : 'hover:bg-slate-50/60'
                        }`}
                      >
                        <td className="py-2 pr-4 font-medium text-slate-900">{h.label}</td>
                        <td className="py-2 px-3 font-mono text-[11px] text-slate-500">
                          {new Date(h.executedAt).toLocaleString()}
                        </td>
                        <td className="py-2 px-3 text-right font-mono font-semibold text-[#1E3A5F]">
                          {h.selectedCategory
                            ? `${h.categories[0]?.score ?? 0}/${h.categories[0]?.maxPoints ?? 0}`
                            : `${h.estimatedTotalScore}/100`}
                        </td>
                        <td className="py-2 px-3 text-right font-mono text-slate-700">
                          {h.totalPassed}/{h.totalFailed}
                        </td>
                        <td className="py-2 pl-3 text-right font-mono text-slate-700">
                          {h.totalInvalidActions}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
