import type { EngineMode } from '../shared/types.ts';

export type NavTab = 'overview' | 'guests' | 'inbox' | 'incidents' | 'logs' | 'eval';

interface TopBarProps {
  activeTab: NavTab;
  onSelectTab: (tab: NavTab) => void;
  engineMode: EngineMode;
  busy: boolean;
  onToggleAutomation: () => void;
  counts: {
    waiting: number;
    unanswered: number;
    activeIncidents: number;
  };
}

const NAV_ITEMS: Array<{ id: NavTab; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'guests', label: 'Guests' },
  { id: 'inbox', label: 'Inbox' },
  { id: 'incidents', label: 'Incidents' },
  { id: 'logs', label: 'Log & Summary' },
  { id: 'eval', label: 'Evaluation Lab' },
];

export function TopBar({
  activeTab,
  onSelectTab,
  engineMode,
  busy,
  onToggleAutomation,
  counts,
}: TopBarProps) {
  const isRunning = engineMode === 'running';
  const isFinished = engineMode === 'finished';

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-white">
      <div className="mx-auto flex h-16 max-w-[1440px] items-center justify-between gap-8 px-6">
        {/* Zone 1: Single-line brand wordmark */}
        <a
          href="#overview"
          onClick={(e) => {
            e.preventDefault();
            onSelectTab('overview');
          }}
          className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
        >
          StayPilot
        </a>

        {/* Zone 2: Concise single-line navigation links */}
        <nav className="hidden md:flex items-center gap-6" aria-label="Primary navigation">
          {NAV_ITEMS.map((item) => {
            const active = activeTab === item.id;
            const suffix =
              item.id === 'guests' && counts.waiting > 0
                ? ` (${counts.waiting})`
                : item.id === 'inbox' && counts.unanswered > 0
                  ? ` (${counts.unanswered})`
                  : item.id === 'incidents' && counts.activeIncidents > 0
                    ? ` (${counts.activeIncidents})`
                    : '';
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                className={`relative py-5 text-sm font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E3A5F] focus-visible:ring-offset-2 ${
                  active ? 'text-[#1E3A5F]' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {item.label}
                {suffix && <span className="font-mono text-xs tabular-nums ml-0.5">{suffix}</span>}
                {active && (
                  <span className="absolute inset-x-0 bottom-0 h-[2px] bg-[#1E3A5F]" aria-hidden="true" />
                )}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: Single primary action button */}
        <div className="flex items-center shrink-0">
          <button
            type="button"
            disabled={busy || isFinished}
            onClick={onToggleAutomation}
            className={`px-4 py-2 text-sm font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E3A5F] focus-visible:ring-offset-2 disabled:opacity-50 disabled:cursor-not-allowed ${
              isRunning
                ? 'bg-red-600 text-white hover:bg-red-700'
                : isFinished
                  ? 'bg-slate-200 text-slate-600'
                  : 'bg-[#1E3A5F] text-white hover:bg-[#162d4b]'
            }`}
          >
            {isRunning ? 'Stop Automation' : isFinished ? 'Day Finished' : 'Start Automation'}
          </button>
        </div>
      </div>

      {/* Compact mobile navigation row */}
      <nav className="flex md:hidden items-center gap-4 overflow-x-auto border-t border-slate-100 px-4 py-2" aria-label="Mobile navigation">
        {NAV_ITEMS.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => onSelectTab(item.id)}
            className={`text-xs font-medium whitespace-nowrap shrink-0 py-1 ${
              activeTab === item.id ? 'text-[#1E3A5F] underline underline-offset-4' : 'text-slate-600'
            }`}
          >
            {item.label}
          </button>
        ))}
      </nav>
    </header>
  );
}
