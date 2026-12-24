import { useCallback, useEffect, useState } from 'react';
import type { HotelSnapshot } from './shared/types.ts';
import { stayPilotApi, type ApiActionResponse } from './lib/api.ts';
import { TopBar, type NavTab } from './components/TopBar.tsx';
import { StatusStrip } from './components/StatusStrip.tsx';
import { OverviewView } from './components/OverviewView.tsx';
import { QueuesView } from './components/QueuesView.tsx';
import { InboxMaintenanceView } from './components/InboxMaintenanceView.tsx';
import { IncidentPanel } from './components/IncidentPanel.tsx';
import { ExecutionLogView } from './components/ExecutionLogView.tsx';
import { EvaluationLabView } from './components/EvaluationLabView.tsx';
import { RoomDrawer } from './components/RoomDrawer.tsx';

interface ToastMessage {
  id: number;
  kind: 'success' | 'error' | 'info';
  text: string;
}

export default function App() {
  const [snapshot, setSnapshot] = useState<HotelSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<NavTab>('overview');
  const [selectedRoom, setSelectedRoom] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const pushToast = useCallback((kind: ToastMessage['kind'], text: string) => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    setToasts((prev) => [{ id, kind, text }, ...prev].slice(0, 4));
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4500);
  }, []);

  useEffect(() => {
    let active = true;
    let pollTimer: ReturnType<typeof setInterval> | undefined;

    const loadInitial = async () => {
      try {
        const data = await stayPilotApi.getState();
        if (active) {
          setSnapshot(data);
          setLoadError(null);
        }
      } catch (err) {
        if (active) {
          setLoadError(err instanceof Error ? err.message : 'Unable to reach StayPilot backend server.');
        }
      }
    };

    void loadInitial();

    // Live SSE stream from independent Node.js controller engine
    const es = new EventSource('/api/stream');
    es.onmessage = (event) => {
      if (!active) return;
      try {
        const data = JSON.parse(event.data) as HotelSnapshot;
        setSnapshot(data);
        setLoadError(null);
      } catch {
        // Ignore malformed frame
      }
    };
    es.onerror = () => {
      // Fallback HTTP poll if SSE temporarily drops
      if (!pollTimer) {
        pollTimer = setInterval(() => {
          void loadInitial();
        }, 4000);
      }
    };

    return () => {
      active = false;
      es.close();
      if (pollTimer) clearInterval(pollTimer);
    };
  }, []);

  const runAction = useCallback(
    async (fn: () => Promise<ApiActionResponse>) => {
      setBusy(true);
      try {
        const res = await fn();
        if (res.snapshot) setSnapshot(res.snapshot);
        pushToast(res.ok ? 'success' : 'error', res.message);
      } catch (err) {
        pushToast('error', err instanceof Error ? err.message : 'Action request failed.');
      } finally {
        setBusy(false);
      }
    },
    [pushToast],
  );

  const selectedRoomObj =
    snapshot && selectedRoom
      ? snapshot.rooms.find((r) => r.room === selectedRoom) ?? null
      : null;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      <TopBar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        engineMode={snapshot?.engineMode ?? 'idle'}
        busy={busy}
        onToggleAutomation={() => {
          if (!snapshot) return;
          void runAction(() =>
            snapshot.engineMode === 'running' ? stayPilotApi.stop() : stayPilotApi.start(),
          );
        }}
        counts={{
          waiting: snapshot?.waitingQueue.length ?? 0,
          unanswered: snapshot?.messages.filter((m) => !m.replied).length ?? 0,
          activeIncidents: snapshot?.incidents.filter((i) => i.status !== 'resolved').length ?? 0,
        }}
      />

      {snapshot && (
        <StatusStrip
          snapshot={snapshot}
          busy={busy}
          onToggleAutoStart={(enabled) => void runAction(() => stayPilotApi.setAutoStart(enabled))}
          onSync={() => void runAction(() => stayPilotApi.sync())}
          onToggleRulesOnly={(rulesOnly) => void runAction(() => stayPilotApi.setRulesOnly(rulesOnly))}
        />
      )}

      <main className="mx-auto w-full max-w-[1440px] flex-1 px-6 py-6">
        {loadError && !snapshot ? (
          <div className="bg-white border border-red-200 rounded-lg p-6 text-sm text-red-800">
            <h1 className="font-display text-base font-semibold text-red-900">
              Backend Connection Error
            </h1>
            <p className="mt-1">{loadError}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-4 rounded-md border border-red-300 bg-red-50 px-3 py-1.5 text-xs font-semibold text-red-800"
            >
              Retry Connection
            </button>
          </div>
        ) : !snapshot ? (
          <div className="space-y-4 animate-pulse" aria-label="Loading hotel operations controller">
            <div className="h-24 rounded-lg bg-white border border-slate-200" />
            <div className="grid grid-cols-1 xl:grid-cols-[1fr_360px] gap-6">
              <div className="h-96 rounded-lg bg-white border border-slate-200" />
              <div className="h-96 rounded-lg bg-white border border-slate-200" />
            </div>
          </div>
        ) : (
          <>
            {activeTab === 'overview' && (
              <OverviewView
                snapshot={snapshot}
                selectedRoom={selectedRoom}
                onSelectRoom={setSelectedRoom}
                onNavigate={setActiveTab}
              />
            )}
            {activeTab === 'guests' && (
              <QueuesView
                snapshot={snapshot}
                busy={busy}
                onAssign={(bookingId, room) => void runAction(() => stayPilotApi.assign(bookingId, room, false))}
              />
            )}
            {activeTab === 'inbox' && (
              <InboxMaintenanceView
                snapshot={snapshot}
                busy={busy}
                onReply={(id, text, topics, escalate) =>
                  void runAction(() => stayPilotApi.reply(id, text, topics, escalate))
                }
                onDispatchRepair={(room, force) => void runAction(() => stayPilotApi.repair(room, force))}
                onDispatchClean={(room, force) => void runAction(() => stayPilotApi.clean(room, force))}
              />
            )}
            {activeTab === 'incidents' && (
              <IncidentPanel
                snapshot={snapshot}
                busy={busy}
                onResolveIncident={(noticeId) => void runAction(() => stayPilotApi.resolveIncident(noticeId))}
                onAssign={(bookingId, room, allowRelocation) =>
                  void runAction(() => stayPilotApi.assign(bookingId, room, allowRelocation))
                }
                onClean={(room, force) => void runAction(() => stayPilotApi.clean(room, force))}
                onRepair={(room, force) => void runAction(() => stayPilotApi.repair(room, force))}
                onReply={(id, text, topics, escalate) =>
                  void runAction(() => stayPilotApi.reply(id, text, topics, escalate))
                }
              />
            )}
            {activeTab === 'logs' && (
              <ExecutionLogView
                snapshot={snapshot}
                busy={busy}
                onResetSession={() => void runAction(() => stayPilotApi.reset())}
              />
            )}
            {activeTab === 'eval' && <EvaluationLabView />}
          </>
        )}
      </main>

      <RoomDrawer
        room={selectedRoomObj}
        waitingBookings={snapshot?.waitingQueue ?? []}
        busy={busy}
        onClose={() => setSelectedRoom(null)}
        onAssign={(bookingId, room) => void runAction(() => stayPilotApi.assign(bookingId, room, false))}
        onClean={(room, force) => void runAction(() => stayPilotApi.clean(room, force))}
        onRepair={(room, force) => void runAction(() => stayPilotApi.repair(room, force))}
        onToggleBlock={(room, blocked, reason) =>
          void runAction(() => stayPilotApi.blockRoom(room, blocked, reason))
        }
      />

      {/* Non-blocking action feedback toasts */}
      {toasts.length > 0 && (
        <div className="fixed bottom-5 right-5 z-50 flex flex-col gap-2 max-w-sm" aria-live="polite">
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`rounded-md border px-4 py-2.5 text-xs font-medium shadow-sm ${
                t.kind === 'error'
                  ? 'border-red-200 bg-red-50 text-red-900'
                  : t.kind === 'success'
                    ? 'border-green-200 bg-green-50 text-green-900'
                    : 'border-slate-200 bg-white text-slate-900'
              }`}
            >
              {t.text}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
