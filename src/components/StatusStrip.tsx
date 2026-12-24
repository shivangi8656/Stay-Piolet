import { RefreshCw } from 'lucide-react';
import type { HotelSnapshot } from '../shared/types.ts';
import { normalizeHotelTimeDisplay } from '../shared/time.ts';

interface StatusStripProps {
  snapshot: HotelSnapshot;
  busy: boolean;
  onSync: () => void;
  onToggleAutoStart: (enabled: boolean) => void;
  onToggleRulesOnly: (rulesOnly: boolean) => void;
}

export function StatusStrip({ snapshot, busy, onSync, onToggleAutoStart, onToggleRulesOnly }: StatusStripProps) {
  const { summary, apiHealth, engineMode, rulesOnly } = snapshot;

  const connMeta = (() => {
    switch (apiHealth.connectionState) {
      case 'connected':
        return { label: 'Connected', color: 'text-green-700' };
      case 'no_active_day':
      case 'day_finished':
        return { label: 'Connected — Waiting for hotel day to start', color: 'text-green-700' };
      case 'auth_failed':
        return {
          label: apiHealth.configured ? 'Authentication Failed' : 'Authentication Failed (Key Missing)',
          color: 'text-red-700',
        };
      case 'rate_limited':
        return { label: 'Rate Limited', color: 'text-amber-700' };
      case 'backend_unavailable':
        return { label: 'Backend Unavailable', color: 'text-red-700' };
      case 'network_error':
        return { label: 'Network Error', color: 'text-red-700' };
      default:
        return { label: 'Disconnected', color: 'text-red-700' };
    }
  })();
  const connLabel = connMeta.label;
  const connColor = connMeta.color;

  const engineLabel =
    engineMode === 'running'
      ? 'Running'
      : engineMode === 'finished'
        ? 'Finished'
        : engineMode === 'paused'
          ? 'Paused'
          : 'Standby';

  const engineColor =
    engineMode === 'running'
      ? 'text-green-700'
      : engineMode === 'paused'
        ? 'text-amber-700'
        : 'text-slate-700';

  return (
    <section className="border-b border-slate-200 bg-white">
      <div className="mx-auto flex flex-wrap items-center justify-between gap-4 max-w-[1440px] px-6 py-3">
        {/* Live clock & concise unboxed metadata */}
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm">
          <div className="flex items-baseline gap-2">
            <span className="text-xs font-medium text-slate-500">Hotel Time</span>
            <span className="font-mono text-lg font-semibold text-slate-900 tabular-nums">
              {normalizeHotelTimeDisplay(snapshot.hotelTime)}
            </span>
          </div>

          <span className="text-slate-300" aria-hidden="true">|</span>

          <div className="flex items-center gap-2 text-xs text-slate-600">
            <span
              className={`font-semibold ${connColor}`}
              title={apiHealth.lastError && apiHealth.connectionState !== 'connected' ? apiHealth.lastError : undefined}
            >
              {connLabel}
            </span>
            <span aria-hidden="true">·</span>
            <span>
              Engine: <strong className={`font-semibold ${engineColor}`}>{engineLabel}</strong>
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">Occupied {summary.occupiedRooms}/20</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">Ready {summary.cleanAvailableRooms}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">Dirty {summary.dirtyRooms}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">Cleaners {summary.cleaningRooms}/2</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">Repair {summary.repairRooms}/1</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums">Events {snapshot.eventsProcessed}</span>
            {snapshot.runtimeCommit && (
              <span className="font-mono" title={snapshot.runtimeCommit}>Build {snapshot.runtimeCommit.slice(0, 8)}</span>
            )}
          </div>
        </div>

        {/* Workspace mode switch & manual sync */}
        <div className="flex items-center gap-3 shrink-0">
          <div className="flex items-center gap-0.5 rounded-md bg-slate-100 p-0.5" role="group" aria-label="Intelligence mode">
            <button
              type="button"
              onClick={() => onToggleRulesOnly(false)}
              className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                !rulesOnly ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Hybrid AI
            </button>
            <button
              type="button"
              onClick={() => onToggleRulesOnly(true)}
              className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 ${
                rulesOnly ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Rules Only
            </button>
          </div>

          <label className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700">
            <input
              type="checkbox"
              checked={snapshot.autoStartArmed}
              disabled={busy || (!snapshot.autoStartArmed && apiHealth.connectionState !== 'no_active_day' && apiHealth.connectionState !== 'day_finished')}
              onChange={(event) => onToggleAutoStart(event.currentTarget.checked)}
            />
            Auto-start next day
          </label>

          <button
            type="button"
            disabled={busy}
            onClick={onSync}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} aria-hidden="true" />
            Sync Now
          </button>
        </div>
      </div>
    </section>
  );
}
