import { AlertTriangle, Clock, ShieldAlert } from 'lucide-react';
import type { HotelSnapshot } from '../shared/types.ts';
import { formatDurationCompact, normalizeHotelTimeDisplay } from '../shared/time.ts';
import { RoomMatrix } from './RoomMatrix.tsx';

interface OverviewViewProps {
  snapshot: HotelSnapshot;
  selectedRoom: string | null;
  onSelectRoom: (room: string) => void;
  onNavigate: (tab: 'overview' | 'guests' | 'inbox' | 'incidents' | 'logs') => void;
}

export function OverviewView({
  snapshot,
  selectedRoom,
  onSelectRoom,
  onNavigate,
}: OverviewViewProps) {
  const {
    nextCriticalAction,
    alerts,
    waitingQueue,
    activeCleaningJobs,
    activeRepairJob,
    recommendedAllocations,
    hotelTime,
    rooms,
  } = snapshot;

  const activeIncidents = snapshot.incidents.filter((i) => i.status !== 'resolved');

  return (
    <div className="space-y-6">
      {/* Top Priority Alerts Banner (if any real warning/critical alerts) */}
      {alerts.length > 0 && (
        <div className="space-y-2" aria-label="Operational alerts">
          {alerts.slice(0, 3).map((alert) => {
            const isCrit = alert.severity === 'critical';
            return (
              <div
                key={alert.alertId}
                className={`flex flex-wrap items-start justify-between gap-3 rounded-lg border px-4 py-3 text-sm ${
                  isCrit
                    ? 'border-red-200 bg-red-50/80 text-red-950'
                    : 'border-amber-200 bg-amber-50/80 text-amber-950'
                }`}
              >
                <div className="flex items-start gap-2.5 min-w-0">
                  {isCrit ? (
                    <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-red-600" aria-hidden="true" />
                  ) : (
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-700" aria-hidden="true" />
                  )}
                  <div className="min-w-0">
                    <span className="font-semibold">{alert.title}</span>
                    <span className="mx-1.5 text-slate-400" aria-hidden="true">·</span>
                    <span className="text-slate-700">{alert.detail}</span>
                  </div>
                </div>
                {alert.category === 'incident' && (
                  <button
                    type="button"
                    onClick={() => onNavigate('incidents')}
                    className="text-xs font-semibold underline underline-offset-2 text-red-800 whitespace-nowrap shrink-0"
                  >
                    Open Incidents
                  </button>
                )}
                {alert.category === 'safety' && (
                  <button
                    type="button"
                    onClick={() => onNavigate('inbox')}
                    className="text-xs font-semibold underline underline-offset-2 text-red-800 whitespace-nowrap shrink-0"
                  >
                    Open Inbox
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Next Critical Action Focal Anchor */}
      <div className="bg-white border border-slate-200 rounded-lg p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="min-w-0 max-w-3xl">
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <span className="font-semibold text-[#1E3A5F]">Next Critical Action</span>
            {nextCriticalAction?.deadline && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums inline-flex items-center gap-1">
                  <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                  Due {normalizeHotelTimeDisplay(nextCriticalAction.deadline)} (
                  {formatDurationCompact(nextCriticalAction.remainingMinutes)} left)
                </span>
              </>
            )}
          </div>
          {nextCriticalAction ? (
            <>
              <h1 className="font-display text-xl font-bold text-slate-900 mt-1">
                {nextCriticalAction.title}
              </h1>
              <p className="text-sm text-slate-600 mt-1">{nextCriticalAction.reason}</p>
            </>
          ) : (
            <>
              <h1 className="font-display text-xl font-bold text-slate-900 mt-1">
                {snapshot.engineMode === 'finished'
                  ? 'Operating day complete'
                  : snapshot.apiHealth.configured
                    ? 'No urgent pending actions'
                    : 'Waiting for API configuration'}
              </h1>
              <p className="text-sm text-slate-600 mt-1">
                {snapshot.engineMode === 'finished'
                  ? 'Automation has halted cleanly. Review the calculated end-of-day summary in Log & Summary.'
                  : snapshot.apiHealth.configured
                    ? 'All current rooms, queues, messages, and maintenance tasks are nominal. Click Start Automation once your official run begins.'
                    : 'Configure HOTEL_API_KEY in your server environment (.env) and click Sync Now to connect to Azzurro Hotels.'}
              </p>
            </>
          )}
        </div>

        <div className="flex items-center gap-3 shrink-0">
          {nextCriticalAction?.kind === 'incident' ? (
            <button
              type="button"
              onClick={() => onNavigate('incidents')}
              className="rounded-md border border-red-300 bg-red-50 px-4 py-2 text-sm font-semibold text-red-800 hover:bg-red-100 whitespace-nowrap"
            >
              Review Incident
            </button>
          ) : nextCriticalAction?.kind === 'reply_safety' || nextCriticalAction?.kind === 'reply_normal' ? (
            <button
              type="button"
              onClick={() => onNavigate('inbox')}
              className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-800 hover:bg-slate-50 whitespace-nowrap"
            >
              Inspect Message
            </button>
          ) : nextCriticalAction?.room ? (
            <button
              type="button"
              onClick={() => onSelectRoom(nextCriticalAction.room!)}
              className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-800 hover:bg-slate-50 whitespace-nowrap"
            >
              Inspect Room {nextCriticalAction.room}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onNavigate('logs')}
              className="rounded-md border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-800 hover:bg-slate-50 whitespace-nowrap"
            >
              View Execution Log
            </button>
          )}
        </div>
      </div>

      {/* Main Split: 4-Floor Room Matrix + Right Operational Sidebar */}
      <div className="grid grid-cols-1 xl:grid-cols-[1fr_360px] gap-6 items-start">
        <RoomMatrix
          rooms={rooms}
          hotelTime={hotelTime}
          selectedRoom={selectedRoom}
          onSelectRoom={onSelectRoom}
        />

        <div className="space-y-5">
          {/* Waiting Queue Panel */}
          <div className="bg-white border border-slate-200 rounded-lg p-5">
            <div className="flex items-baseline justify-between gap-2 pb-3 border-b border-slate-100">
              <h2 className="font-display text-sm font-semibold text-slate-900">
                Waiting Queue <span className="font-mono tabular-nums text-slate-500">({waitingQueue.length})</span>
              </h2>
              <button
                type="button"
                onClick={() => onNavigate('guests')}
                className="text-xs font-medium text-[#1E3A5F] hover:underline"
              >
                All guests
              </button>
            </div>
            {waitingQueue.length === 0 ? (
              <p className="text-xs text-slate-500 py-4">
                No arrived guests waiting for a room.
              </p>
            ) : (
              <ul className="divide-y divide-slate-100 mt-1">
                {waitingQueue.slice(0, 6).map((b) => {
                  const rec = recommendedAllocations.find((a) => a.bookingId === b.bookingId);
                  return (
                    <li key={b.bookingId} className="py-2.5 text-xs">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="font-semibold text-slate-900 truncate">{b.guestName}</span>
                        <span className="font-mono tabular-nums text-amber-800 shrink-0">
                          Due {normalizeHotelTimeDisplay(b.waitDeadline)}
                        </span>
                      </div>
                      <div className="text-slate-600 mt-0.5">
                        <span className="capitalize">{b.requestedRoomType}</span>
                        {b.stepFree ? ' · Step-free (F1)' : ''}
                        {rec ? ` · Match → ${rec.room}` : ''}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Resource Utilization Timeline */}
          <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <div className="flex items-baseline justify-between gap-2 pb-3 border-b border-slate-100">
              <h2 className="font-display text-sm font-semibold text-slate-900">
                Staff Resources
              </h2>
              <button
                type="button"
                onClick={() => onNavigate('inbox')}
                className="text-xs font-medium text-[#1E3A5F] hover:underline"
              >
                Details
              </button>
            </div>

            <div className="space-y-2">
              <div className="flex items-baseline justify-between text-xs">
                <span className="font-semibold text-slate-800">Housekeeping (30m / job)</span>
                <span className="font-mono tabular-nums text-slate-600">
                  {activeCleaningJobs.length}/2 active
                </span>
              </div>
              {[0, 1].map((slot) => {
                const job = activeCleaningJobs[slot];
                return (
                  <div
                    key={slot}
                    className="flex items-center justify-between rounded border border-slate-200 bg-slate-50 px-3 py-2 text-xs"
                  >
                    <span className="text-slate-700 font-medium">
                      Cleaner {slot + 1} · {job ? `Room ${job.room}` : 'Available'}
                    </span>
                    <span className="font-mono tabular-nums text-slate-500">
                      {job ? `ETA ${normalizeHotelTimeDisplay(job.eta)}` : 'Idle'}
                    </span>
                  </div>
                );
              })}
            </div>

            <div className="space-y-2 pt-2 border-t border-slate-100">
              <div className="flex items-baseline justify-between text-xs">
                <span className="font-semibold text-slate-800">Maintenance (45m / job)</span>
                <span className="font-mono tabular-nums text-slate-600">
                  {activeRepairJob ? '1/1 active' : '0/1 active'}
                </span>
              </div>
              <div className="flex items-center justify-between rounded border border-slate-200 bg-slate-50 px-3 py-2 text-xs">
                <span className="text-slate-700 font-medium">
                  Technician · {activeRepairJob ? `Room ${activeRepairJob.room}` : 'Available'}
                </span>
                <span className="font-mono tabular-nums text-slate-500">
                  {activeRepairJob ? `ETA ${normalizeHotelTimeDisplay(activeRepairJob.eta)}` : 'Idle'}
                </span>
              </div>
            </div>
          </div>

          {/* Active Notice Summary */}
          {activeIncidents.length > 0 && (
            <div
              className={`rounded-lg p-5 border ${
                activeIncidents[0].status === 'verified_hold'
                  ? 'bg-green-50/70 border-green-200'
                  : 'bg-red-50/70 border-red-200'
              }`}
            >
              <div className="flex items-baseline justify-between gap-2">
                <h2
                  className={`font-display text-sm font-semibold ${
                    activeIncidents[0].status === 'verified_hold'
                      ? 'text-green-900'
                      : 'text-red-900'
                  }`}
                >
                  {activeIncidents[0].status === 'verified_hold'
                    ? 'Notice Verified (Hold)'
                    : `Active Incident Notice (${activeIncidents.length})`}
                </h2>
                <button
                  type="button"
                  onClick={() => onNavigate('incidents')}
                  className={`text-xs font-semibold hover:underline ${
                    activeIncidents[0].status === 'verified_hold'
                      ? 'text-green-800'
                      : 'text-red-800'
                  }`}
                >
                  Manage
                </button>
              </div>
              <p
                className={`text-xs mt-2 ${
                  activeIncidents[0].status === 'verified_hold'
                    ? 'text-green-900'
                    : 'text-red-900'
                }`}
              >
                {activeIncidents[0].summary}
              </p>
              {activeIncidents[0].roomObjectives && activeIncidents[0].roomObjectives.length > 0 && (
                <p className="text-xs font-mono text-slate-700 mt-1.5">
                  {activeIncidents[0].roomObjectives.filter((o) => o.satisfied).length}/
                  {activeIncidents[0].roomObjectives.length} required room(s) verified
                  {activeIncidents[0].deadline
                    ? ` · due ${normalizeHotelTimeDisplay(activeIncidents[0].deadline)}`
                    : ''}
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Recent Explainable Decisions */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="flex items-baseline justify-between gap-2 pb-3 border-b border-slate-100">
          <h2 className="font-display text-sm font-semibold text-slate-900">
            Recent Automated & Manual Decisions
          </h2>
          <button
            type="button"
            onClick={() => onNavigate('logs')}
            className="text-xs font-medium text-[#1E3A5F] hover:underline"
          >
            Full audit log
          </button>
        </div>
        {snapshot.recentLogs.length === 0 ? (
          <p className="text-xs text-slate-500 py-4">
            Decision entries will appear here once StayPilot syncs events or executes actions.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-100 text-slate-500">
                  <th className="py-2 pr-4 font-medium">Hotel Time</th>
                  <th className="py-2 pr-4 font-medium">Action</th>
                  <th className="py-2 pr-4 font-medium">Source</th>
                  <th className="py-2 pr-4 font-medium">Status</th>
                  <th className="py-2 font-medium">Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {snapshot.recentLogs.slice(0, 6).map((log) => (
                  <tr key={log.logId} className="hover:bg-slate-50">
                    <td className="py-2.5 pr-4 font-mono tabular-nums text-slate-700 whitespace-nowrap">
                      {normalizeHotelTimeDisplay(log.hotelTime)}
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
                    <td className="py-2.5 text-slate-600 max-w-md truncate">{log.reason}</td>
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
