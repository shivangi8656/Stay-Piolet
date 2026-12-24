import { useState } from 'react';
import { X } from 'lucide-react';
import type { BookingInfo, RoomInfo } from '../shared/types.ts';
import { normalizeHotelTimeDisplay } from '../shared/time.ts';

interface RoomDrawerProps {
  room: RoomInfo | null;
  waitingBookings: BookingInfo[];
  busy: boolean;
  onClose: () => void;
  onAssign: (bookingId: string, room: string) => void;
  onClean: (room: string, force: boolean) => void;
  onRepair: (room: string, force: boolean) => void;
  onToggleBlock: (room: string, blocked: boolean, reason?: string) => void;
}

export function RoomDrawer({
  room,
  waitingBookings,
  busy,
  onClose,
  onAssign,
  onClean,
  onRepair,
  onToggleBlock,
}: RoomDrawerProps) {
  const [selectedBookingId, setSelectedBookingId] = useState('');
  const [blockReason, setBlockReason] = useState('');

  if (!room) return null;

  const eligibleBookingId =
    selectedBookingId && waitingBookings.some((b) => b.bookingId === selectedBookingId)
      ? selectedBookingId
      : waitingBookings[0]?.bookingId ?? '';

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-slate-900/25" role="dialog" aria-modal="true" aria-label={`Room ${room.room} details`}>
      <div className="h-full w-full max-w-md bg-white border-l border-slate-200 flex flex-col">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200">
          <div>
            <h3 className="font-display text-lg font-bold text-slate-900">
              Room <span className="font-mono tabular-nums">{room.room}</span>
            </h3>
            <p className="text-xs text-slate-500 capitalize">
              Floor {room.floor} · {room.roomType} room{room.stepFree ? ' · Step-free access' : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close room details"
            className="rounded-md p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-6">
          {/* Status Summary */}
          <dl className="grid grid-cols-2 gap-y-3 gap-x-4 text-sm pb-5 border-b border-slate-100">
            <div>
              <dt className="text-xs text-slate-500">Current Status</dt>
              <dd className="font-semibold capitalize text-slate-900 mt-0.5">{room.status}</dd>
            </div>
            <div>
              <dt className="text-xs text-slate-500">Current Occupant</dt>
              <dd className="font-medium text-slate-900 mt-0.5">
                {room.currentGuestName || room.occupiedBy || room.currentBookingId || 'None'}
              </dd>
            </div>
            {room.cleanerInside && (
              <div>
                <dt className="text-xs text-slate-500">Cleaner Inside</dt>
                <dd className="font-semibold text-sky-800 mt-0.5">Yes</dd>
              </div>
            )}
            {room.lastSyncedAt && (
              <div>
                <dt className="text-xs text-slate-500">Last Synced</dt>
                <dd className="font-mono tabular-nums text-slate-700 mt-0.5">
                  {normalizeHotelTimeDisplay(room.lastSyncedAt)}
                </dd>
              </div>
            )}
            {room.reservedByNoticeId && (
              <div className="col-span-2">
                <dt className="text-xs text-amber-800 font-medium">Notice Reservation</dt>
                <dd className="text-amber-900 mt-0.5">
                  {room.reservedByNoticeId}
                  {room.reservedUntil ? ` (until ${normalizeHotelTimeDisplay(room.reservedUntil)})` : ''}
                </dd>
              </div>
            )}
            {room.dirty && (
              <>
                <div>
                  <dt className="text-xs text-slate-500">Dirty Since</dt>
                  <dd className="font-mono tabular-nums text-slate-900 mt-0.5">
                    {normalizeHotelTimeDisplay(room.dirtySince)}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Clean Deadline (4h)</dt>
                  <dd className="font-mono tabular-nums font-semibold text-amber-800 mt-0.5">
                    {normalizeHotelTimeDisplay(room.cleanDeadline)}
                  </dd>
                </div>
              </>
            )}
            {(room.cleaning || room.cleanerInside) && (
              <>
                <div>
                  <dt className="text-xs text-slate-500">Cleaning Started</dt>
                  <dd className="font-mono tabular-nums text-slate-900 mt-0.5">
                    {normalizeHotelTimeDisplay(room.cleaningStartedAt)}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-slate-500">Cleaning ETA (30m)</dt>
                  <dd className="font-mono tabular-nums text-sky-800 mt-0.5">
                    {normalizeHotelTimeDisplay(room.cleaningEta)}
                  </dd>
                </div>
              </>
            )}
            {room.issueDescription && (
              <div className="col-span-2">
                <dt className="text-xs text-slate-500">Reported Equipment Issue</dt>
                <dd className="text-slate-800 mt-0.5">{room.issueDescription}</dd>
              </div>
            )}
            {room.blocked && (
              <div className="col-span-2">
                <dt className="text-xs text-red-700 font-medium">Restriction Reason</dt>
                <dd className="text-red-800 mt-0.5">{room.blockReason || 'Blocked by incident policy'}</dd>
              </div>
            )}
          </dl>

          {/* Manual Assign Action */}
          <div className="space-y-2.5 pb-5 border-b border-slate-100">
            <h4 className="font-display text-sm font-semibold text-slate-900">Manual Assignment</h4>
            <p className="text-xs text-slate-500">
              Validated against room readiness, size upgrade rules, and step-free constraints before calling POST /assign.
            </p>
            {waitingBookings.length === 0 ? (
              <p className="text-xs text-slate-500 italic">No arrived guests currently waiting for assignment.</p>
            ) : (
              <div className="flex flex-col gap-2">
                <select
                  value={eligibleBookingId}
                  onChange={(e) => setSelectedBookingId(e.target.value)}
                  className="w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-[#1E3A5F] focus:outline-none focus:ring-1 focus:ring-[#1E3A5F]"
                >
                  {waitingBookings.map((b) => (
                    <option key={b.bookingId} value={b.bookingId}>
                      {b.guestName} ({b.bookingId}) — {b.requestedRoomType}
                      {b.stepFree ? ' · step_free' : ''}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={busy || !eligibleBookingId}
                  onClick={() => onAssign(eligibleBookingId, room.room)}
                  className="w-full rounded-md bg-[#1E3A5F] px-4 py-2 text-sm font-semibold text-white hover:bg-[#162d4b] disabled:opacity-50"
                >
                  Assign to Room {room.room}
                </button>
              </div>
            )}
          </div>

          {/* Housekeeping & Maintenance Actions */}
          <div className="space-y-2.5 pb-5 border-b border-slate-100">
            <h4 className="font-display text-sm font-semibold text-slate-900">Housekeeping & Maintenance</h4>
            <div className="grid grid-cols-2 gap-2.5">
              <button
                type="button"
                disabled={busy || room.occupied || room.cleaning}
                onClick={() => onClean(room.room, false)}
                className="rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-45"
              >
                Dispatch Cleaner
              </button>
              <button
                type="button"
                disabled={busy || room.repairing}
                onClick={() => onRepair(room.room, true)}
                className="rounded-md border border-slate-300 bg-white px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-45"
              >
                Dispatch Repair
              </button>
            </div>
            <p className="text-[11px] text-slate-500">
              Cleaners take 30m (max 2 active, unoccupied only). Repair takes 45m (max 1 active).
            </p>
          </div>

          {/* Local Incident Block Control */}
          <div className="space-y-2.5">
            <h4 className="font-display text-sm font-semibold text-slate-900">Allocation Restriction</h4>
            {!room.blocked ? (
              <>
                <input
                  type="text"
                  value={blockReason}
                  onChange={(e) => setBlockReason(e.target.value)}
                  placeholder="Reason (e.g., notice restriction, pending inspection)"
                  className="w-full rounded-md border border-slate-300 px-3 py-2 text-xs text-slate-900 focus:border-[#1E3A5F] focus:outline-none focus:ring-1 focus:ring-[#1E3A5F]"
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    onToggleBlock(room.room, true, blockReason);
                    setBlockReason('');
                  }}
                  className="w-full rounded-md border border-red-300 bg-red-50 px-3 py-2 text-xs font-semibold text-red-700 hover:bg-red-100 disabled:opacity-50"
                >
                  Block Room from Auto-Allocation
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => onToggleBlock(room.room, false)}
                className="w-full rounded-md border border-green-300 bg-green-50 px-3 py-2 text-xs font-semibold text-green-800 hover:bg-green-100 disabled:opacity-50"
              >
                Lift Restriction & Re-enable Room
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
