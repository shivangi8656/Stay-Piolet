import { useState } from 'react';
import { Download, RotateCcw } from 'lucide-react';
import type { HotelSnapshot } from '../shared/types.ts';
import { normalizeHotelTimeDisplay } from '../shared/time.ts';

interface ExecutionLogViewProps {
  snapshot: HotelSnapshot;
  busy: boolean;
  onResetSession: () => void;
}

type LogFilter = 'all' | 'assign' | 'clean' | 'repair' | 'reply' | 'incident' | 'validation' | 'api_error';

export function ExecutionLogView({ snapshot, busy, onResetSession }: ExecutionLogViewProps) {
  const [filter, setFilter] = useState<LogFilter>('all');
  const { summary, apiHealth, recentLogs } = snapshot;

  const filteredLogs = recentLogs.filter((l) => (filter === 'all' ? true : l.category === filter));

  const summaryMetrics = [
    { label: 'Guests Assigned', value: `${summary.guestsAssigned}`, sub: `${summary.guestsAssignedOnTime} on time · ${summary.guestsMissedDeadline} late` },
    { label: 'Step-Free Floor 1', value: `${summary.stepFreeAssignedFloor1}`, sub: `${summary.upgradesGiven} room upgrades` },
    { label: 'Housekeeping Cleans', value: `${summary.cleanJobsCompleted}/${summary.cleanJobsStarted}`, sub: `${summary.cleanJobsOnTime} on time · ${summary.cleanJobsOverdue} overdue` },
    { label: 'Messages Replied', value: `${summary.messagesReplied}/${summary.messagesReceived}`, sub: `${summary.messagesRepliedOnTime} within SLA` },
    { label: 'Safety Messages', value: `${summary.safetyMessages}`, sub: `${summary.safetyRepliedOnTime} replied within 30m` },
    { label: 'Escalations Triggered', value: `${summary.refundEscalations + summary.otherEscalations}`, sub: `${summary.refundEscalations} refund · ${summary.otherEscalations} safety` },
    { label: 'Repairs Dispatched', value: `${summary.repairsDispatched}`, sub: `${summary.repairsCompleted} completed · ${summary.repairsOnTime} on time` },
    { label: 'Incident Notices', value: `${summary.noticesReceived}`, sub: `${summary.noticesHandled} handled · ${summary.duplicateActionsPrevented} dupes blocked` },
  ];

  return (
    <div className="space-y-6">
      {/* End-of-Day Operational Summary (strictly factual, no fabricated scores) */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-2 pb-4 border-b border-slate-100">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-900">
              {summary.dayFinished ? 'End-of-Day Operational Summary' : 'Running Operational Summary'}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Factual counts calculated directly from real API responses and verified actions (no estimated scores).
            </p>
          </div>
          <span className="font-mono text-xs tabular-nums text-slate-600">
            Hotel time {normalizeHotelTimeDisplay(summary.hotelTime)} · API {apiHealth.totalRequests} reqs (
            {apiHealth.failedRequests} err, {apiHealth.retriedRequests} retry, cap {apiHealth.currentRpsCap} req/s)
          </span>
        </div>

        <dl className="grid grid-cols-2 md:grid-cols-4 gap-x-6 gap-y-5 mt-4">
          {summaryMetrics.map((m) => (
            <div key={m.label} className="border-b border-slate-100 pb-3">
              <dt className="text-xs text-slate-500">{m.label}</dt>
              <dd className="font-mono text-2xl font-semibold text-slate-900 tabular-nums mt-1">
                {m.value}
              </dd>
              <dd className="text-[11px] text-slate-500 mt-0.5">{m.sub}</dd>
            </div>
          ))}
        </dl>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-4 mt-2 text-xs text-slate-600">
          <div>
            Validation rejections prevented: <strong className="font-mono tabular-nums text-slate-900">{summary.validationRejections}</strong>
            {' · '}
            Duplicate events skipped: <strong className="font-mono tabular-nums text-slate-900">{snapshot.duplicatesSkipped}</strong>
            {' · '}
            Avg API latency: <strong className="font-mono tabular-nums text-slate-900">{apiHealth.avgLatencyMs}ms</strong>
            {' · '}
            Gemini hybrid: <strong className="text-slate-900">{apiHealth.geminiConfigured ? 'Configured' : 'Rules fallback'}</strong>
          </div>
          <div className="flex items-center gap-2">
            <a
              href="/api/logs/export"
              download="staypilot-run-log.json"
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              Export Log JSON
            </a>
            <button
              type="button"
              disabled={busy}
              onClick={onResetSession}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              Reset Local State
            </button>
          </div>
        </div>
      </div>

      {/* Explainable Execution Log */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-100">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-900">
              Live Execution & Decision Log
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Every automated and manual decision records its source, validation status, latency, and plain-English reason.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1 bg-slate-100 p-1 rounded-md mt-4 w-fit">
          {(['all', 'assign', 'clean', 'repair', 'reply', 'incident', 'validation', 'api_error'] as LogFilter[]).map(
            (cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setFilter(cat)}
                className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                  filter === cat ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {cat.replace('_', ' ')}
              </button>
            ),
          )}
        </div>

        {filteredLogs.length === 0 ? (
          <p className="text-sm text-slate-500 py-6">No execution log entries match this category.</p>
        ) : (
          <div className="overflow-x-auto mt-3">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-100 text-slate-500">
                  <th className="py-2 pr-4 font-medium">Hotel Time</th>
                  <th className="py-2 pr-4 font-medium">Category</th>
                  <th className="py-2 pr-4 font-medium">Action</th>
                  <th className="py-2 pr-4 font-medium">Source</th>
                  <th className="py-2 pr-4 font-medium">Status</th>
                  <th className="py-2 pr-4 font-medium">Reason</th>
                  <th className="py-2 text-right font-medium">Latency</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredLogs.map((log) => (
                  <tr key={log.logId} className="hover:bg-slate-50 align-top">
                    <td className="py-2.5 pr-4 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      {normalizeHotelTimeDisplay(log.hotelTime)}
                    </td>
                    <td className="py-2.5 pr-4 text-slate-500 whitespace-nowrap capitalize">
                      {log.category.replace('_', ' ')}
                    </td>
                    <td className="py-2.5 pr-4 font-medium text-slate-900 whitespace-nowrap">
                      {log.action}
                    </td>
                    <td className="py-2.5 pr-4 text-slate-600 whitespace-nowrap capitalize">
                      {log.source.replace('_', ' ')}
                    </td>
                    <td
                      className={`py-2.5 pr-4 font-semibold whitespace-nowrap capitalize ${
                        log.status === 'success'
                          ? 'text-green-700'
                          : log.status === 'error' || log.status === 'rejected'
                            ? 'text-red-700'
                            : log.status === 'warning'
                              ? 'text-amber-800'
                              : 'text-slate-600'
                      }`}
                    >
                      {log.status}
                    </td>
                    <td className="py-2.5 pr-4 text-slate-600 max-w-md">{log.reason}</td>
                    <td className="py-2.5 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                      {log.latencyMs !== undefined ? `${log.latencyMs}ms` : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
