import { useState } from 'react';
import type { HotelSnapshot } from '../shared/types.ts';
import { diffHotelMinutes, formatDurationCompact, normalizeHotelTimeDisplay } from '../shared/time.ts';

interface QueuesViewProps {
  snapshot: HotelSnapshot;
  busy: boolean;
  onAssign: (bookingId: string, room: string) => void;
}

type BookingFilter = 'all' | 'waiting' | 'upcoming' | 'checked_in' | 'step_free' | 'cancelled';

export function QueuesView({ snapshot, busy, onAssign }: QueuesViewProps) {
  const [filter, setFilter] = useState<BookingFilter>('all');
  const [search, setSearch] = useState('');

  const { bookings, waitingQueue, recommendedAllocations, hotelTime } = snapshot;

  const filtered = bookings.filter((b) => {
    if (filter === 'waiting' && !(b.status === 'arrived' && !b.assignedRoom)) return false;
    if (filter === 'upcoming' && !((b.status === 'confirmed' || b.status === 'expected') && !b.assignedRoom)) return false;
    if (filter === 'checked_in' && b.status !== 'checked_in') return false;
    if (filter === 'step_free' && !b.stepFree) return false;
    if (filter === 'cancelled' && b.status !== 'cancelled') return false;

    if (search.trim()) {
      const q = search.toLowerCase();
      return (
        b.guestName.toLowerCase().includes(q) ||
        b.bookingId.toLowerCase().includes(q) ||
        b.comment.toLowerCase().includes(q) ||
        (b.assignedRoom ?? '').toLowerCase().includes(q)
      );
    }
    return true;
  });

  const filters: Array<{ id: BookingFilter; label: string }> = [
    { id: 'all', label: `All (${bookings.length})` },
    { id: 'waiting', label: `Waiting (${waitingQueue.length})` },
    { id: 'upcoming', label: 'Upcoming' },
    { id: 'checked_in', label: 'In House' },
    { id: 'step_free', label: 'Step-free' },
    { id: 'cancelled', label: 'Cancelled' },
  ];

  return (
    <div className="space-y-6">
      {/* Collective Allocation Recommendations */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="pb-3 border-b border-slate-100">
          <h2 className="font-display text-base font-semibold text-slate-900">
            Waiting Queue & Collective Match Recommendations
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Exact weighted optimization across eligible rooms preserving scarce Floor 1 step-free and family inventory.
          </p>
        </div>
        {waitingQueue.length === 0 ? (
          <p className="text-sm text-slate-500 py-5">
            No guests are currently waiting for room assignment.
          </p>
        ) : (
          <div className="overflow-x-auto mt-2">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-100 text-slate-500">
                  <th className="py-2 pr-4 font-medium">Guest / Booking</th>
                  <th className="py-2 pr-4 font-medium">Type & Access</th>
                  <th className="py-2 pr-4 font-medium">Wait Deadline (30m)</th>
                  <th className="py-2 pr-4 font-medium">Recommended Room</th>
                  <th className="py-2 pr-4 font-medium">Reasoning</th>
                  <th className="py-2 text-right font-medium">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {waitingQueue.map((b) => {
                  const rec = recommendedAllocations.find((a) => a.bookingId === b.bookingId);
                  const rem = b.waitDeadline ? diffHotelMinutes(hotelTime, b.waitDeadline) : null;
                  return (
                    <tr key={b.bookingId} className="hover:bg-slate-50">
                      <td className="py-3 pr-4">
                        <div className="font-semibold text-slate-900">{b.guestName}</div>
                        <div className="font-mono text-slate-500">{b.bookingId}</div>
                      </td>
                      <td className="py-3 pr-4 capitalize text-slate-700">
                        {b.roomTypeKnown ? b.requestedRoomType : 'Unknown type'}
                        {b.roomTypeKnown &&
                          b.effectiveMinRoomType &&
                          b.effectiveMinRoomType !== b.requestedRoomType && (
                            <span className="font-semibold text-amber-800">
                              {' '}
                              → min {b.effectiveMinRoomType}
                            </span>
                          )}
                        {b.stepFree || b.preferences.mandatory.stepFree ? ' · Step-free (F1)' : ''}
                        {b.preferences.needsReview && (
                          <div className="text-[11px] normal-case font-medium text-amber-800 mt-0.5">
                            Comment needs review
                          </div>
                        )}
                      </td>
                      <td className="py-3 pr-4 font-mono tabular-nums whitespace-nowrap">
                        <span className={rem !== null && rem <= 10 ? 'font-semibold text-red-700' : 'text-amber-800'}>
                          {normalizeHotelTimeDisplay(b.waitDeadline)} ({formatDurationCompact(rem)})
                        </span>
                      </td>
                      <td className="py-3 pr-4 font-mono font-semibold text-[#1E3A5F]">
                        {rec ? `Room ${rec.room}${rec.isUpgrade ? ' (upgrade)' : ''}` : 'No clean room'}
                      </td>
                      <td className="py-3 pr-4 text-slate-600 max-w-sm">
                        {rec ? rec.reason : 'Waiting for housekeeping turnover or room release.'}
                      </td>
                      <td className="py-3 text-right whitespace-nowrap">
                        {rec && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => onAssign(b.bookingId, rec.room)}
                            className="rounded-md bg-[#1E3A5F] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#162d4b] disabled:opacity-50"
                          >
                            Assign {rec.room}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Booking Preference Tracker */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-100">
          <div>
            <h2 className="font-display text-base font-semibold text-slate-900">
              Booking Preference Tracker
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Synchronized local booking ledger reconciled from live events and hourly reports.
            </p>
          </div>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search guest, booking ID, comment..."
            className="w-full sm:w-64 rounded-md border border-slate-300 px-3 py-1.5 text-xs text-slate-900 focus:border-[#1E3A5F] focus:outline-none focus:ring-1 focus:ring-[#1E3A5F]"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1 bg-slate-100 p-1 rounded-md mt-4 w-fit">
          {filters.map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => setFilter(f.id)}
              className={`px-3 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                filter === f.id ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        {filtered.length === 0 ? (
          <p className="text-sm text-slate-500 py-6">No bookings match the current filter.</p>
        ) : (
          <div className="overflow-x-auto mt-3">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-100 text-slate-500">
                  <th className="py-2 pr-4 font-medium">Guest / ID</th>
                  <th className="py-2 pr-4 font-medium">Status / Room</th>
                  <th className="py-2 pr-4 font-medium">Booking Comment</th>
                  <th className="py-2 pr-4 font-medium">Mandatory Constraints</th>
                  <th className="py-2 pr-4 font-medium">Flexible Preferences</th>
                  <th className="py-2 font-medium">Source</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filtered.map((b) => (
                  <tr key={b.bookingId} className="hover:bg-slate-50 align-top">
                    <td className="py-3 pr-4 whitespace-nowrap">
                      <div className="font-semibold text-slate-900">{b.guestName}</div>
                      <div className="font-mono text-slate-500">
                        {b.bookingId} ·{' '}
                        <span className="capitalize">
                          {b.roomTypeKnown ? b.requestedRoomType : 'unknown'}
                        </span>
                        {b.roomTypeKnown &&
                          b.effectiveMinRoomType &&
                          b.effectiveMinRoomType !== b.requestedRoomType && (
                            <span className="text-amber-800 font-semibold">
                              {' '}
                              → {b.effectiveMinRoomType}+
                            </span>
                          )}
                      </div>
                    </td>
                    <td className="py-3 pr-4 whitespace-nowrap">
                      <div className="font-medium capitalize text-slate-800">{b.status.replace('_', ' ')}</div>
                      <div className="font-mono text-slate-500">
                        {b.assignedRoom ? `Room ${b.assignedRoom}` : b.arrivalTime ? `ETA ${normalizeHotelTimeDisplay(b.arrivalTime)}` : 'Unassigned'}
                      </div>
                    </td>
                    <td className="py-3 pr-4 text-slate-700 max-w-xs">
                      {b.comment || <span className="text-slate-400">No comment</span>}
                      {b.preferences.needsReview && (
                        <div className="text-[11px] font-medium text-amber-800 mt-0.5">
                          Unrecognized — review needed
                        </div>
                      )}
                    </td>
                    <td className="py-3 pr-4 text-slate-800 max-w-xs">
                      {b.preferences.mandatory.notes.length > 0
                        ? b.preferences.mandatory.notes.join(' · ')
                        : b.stepFree || b.preferences.mandatory.stepFree
                          ? 'Step-free (Floor 1)'
                          : <span className="text-slate-400">None</span>}
                    </td>
                    <td className="py-3 pr-4 text-slate-600 max-w-xs">
                      {b.preferences.flexible.notes.length > 0
                        ? b.preferences.flexible.notes.join(' · ')
                        : <span className="text-slate-400">None</span>}
                    </td>
                    <td className="py-3 whitespace-nowrap text-slate-500 capitalize">
                      {b.preferences.source.replace('_', ' ')}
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
