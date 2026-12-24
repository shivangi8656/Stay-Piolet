import type { RoomInfo, RoomStatus } from '../shared/types.ts';
import { diffHotelMinutes, formatDurationCompact } from '../shared/time.ts';

interface RoomMatrixProps {
  rooms: RoomInfo[];
  hotelTime: string;
  selectedRoom: string | null;
  onSelectRoom: (roomCode: string) => void;
}

const STATUS_STYLE: Record<
  RoomStatus,
  { label: string; bg: string; border: string; text: string; labelColor: string }
> = {
  clean: {
    label: 'Ready',
    bg: 'bg-white',
    border: 'border-slate-200 hover:border-[#1E3A5F]',
    text: 'text-slate-900',
    labelColor: 'text-green-700',
  },
  occupied: {
    label: 'Occupied',
    bg: 'bg-slate-100',
    border: 'border-slate-300 hover:border-[#1E3A5F]',
    text: 'text-slate-900',
    labelColor: 'text-[#1E3A5F]',
  },
  dirty: {
    label: 'Dirty',
    bg: 'bg-amber-50/70',
    border: 'border-amber-300 hover:border-amber-600',
    text: 'text-slate-900',
    labelColor: 'text-amber-800',
  },
  cleaning: {
    label: 'Cleaning',
    bg: 'bg-sky-50/70',
    border: 'border-sky-300 hover:border-sky-600',
    text: 'text-slate-900',
    labelColor: 'text-sky-800',
  },
  maintenance: {
    label: 'Repairing',
    bg: 'bg-orange-50/80',
    border: 'border-orange-300 hover:border-orange-600',
    text: 'text-slate-900',
    labelColor: 'text-orange-800',
  },
  blocked: {
    label: 'Blocked',
    bg: 'bg-red-50/80',
    border: 'border-red-300 hover:border-red-600',
    text: 'text-red-950',
    labelColor: 'text-red-700',
  },
  unknown: {
    label: 'No Data',
    bg: 'bg-slate-50/70',
    border: 'border-slate-200 hover:border-slate-400',
    text: 'text-slate-700',
    labelColor: 'text-slate-500',
  },
};

const FLOORS = [4, 3, 2, 1];

export function RoomMatrix({ rooms, hotelTime, selectedRoom, onSelectRoom }: RoomMatrixProps) {
  const byFloor = new Map<number, RoomInfo[]>();
  for (const r of rooms) {
    const list = byFloor.get(r.floor) ?? [];
    list.push(r);
    byFloor.set(r.floor, list);
  }

  return (
    <div className="bg-white border border-slate-200 rounded-lg p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2 pb-4 border-b border-slate-100">
        <div>
          <h2 className="font-display text-base font-semibold text-slate-900">
            Four-Floor Room Matrix
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            20 rooms · Units 1–2 single · 3–4 double · 5 family · Floor 1 is step-free
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs text-slate-600">
          <span className="font-medium text-green-700">Ready</span>
          <span aria-hidden="true">·</span>
          <span className="font-medium text-[#1E3A5F]">Occupied</span>
          <span aria-hidden="true">·</span>
          <span className="font-medium text-amber-800">Dirty</span>
          <span aria-hidden="true">·</span>
          <span className="font-medium text-sky-800">Cleaning</span>
          <span aria-hidden="true">·</span>
          <span className="font-medium text-orange-800">Repairing</span>
          <span aria-hidden="true">·</span>
          <span className="font-medium text-red-700">Blocked</span>
        </div>
      </div>

      <div className="mt-4 space-y-3">
        {FLOORS.map((floor) => {
          const floorRooms = (byFloor.get(floor) ?? []).sort((a, b) => a.unit - b.unit);
          return (
            <div key={floor} className="grid grid-cols-1 sm:grid-cols-[92px_1fr] gap-2 sm:gap-3 items-stretch">
              <div className="flex sm:flex-col sm:justify-center sm:items-start items-center justify-between px-1">
                <span className="font-display text-sm font-semibold text-slate-900">
                  Floor {floor}
                </span>
                <span className="text-xs text-slate-500">
                  {floor === 1 ? 'Step-free' : 'Stairs/lift'}
                </span>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
                {floorRooms.map((room) => {
                  const st = STATUS_STYLE[room.status] ?? STATUS_STYLE.unknown;
                  const isSelected = selectedRoom === room.room;
                  const cleanRem = room.cleanDeadline ? diffHotelMinutes(hotelTime, room.cleanDeadline) : null;
                  const cleanEtaRem = room.cleaningEta ? diffHotelMinutes(hotelTime, room.cleaningEta) : null;
                  const repairEtaRem = room.repairEta ? diffHotelMinutes(hotelTime, room.repairEta) : null;

                  return (
                    <button
                      key={room.room}
                      type="button"
                      onClick={() => onSelectRoom(room.room)}
                      className={`text-left rounded-md border p-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#1E3A5F] ${st.bg} ${st.border} ${
                        isSelected ? 'ring-2 ring-[#1E3A5F] border-[#1E3A5F]' : ''
                      }`}
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <span className={`font-mono text-sm font-semibold tabular-nums ${st.text}`}>
                          {room.room}
                        </span>
                        <span className={`text-[11px] font-semibold whitespace-nowrap ${st.labelColor}`}>
                          {st.label}
                        </span>
                      </div>

                      <div className="mt-1 text-xs text-slate-500 capitalize">
                        {room.roomType}
                        {room.stepFree ? ' · F1' : ''}
                        {room.needsRepair && !room.repairing ? ' · Fault' : ''}
                      </div>

                      <div className="mt-2 min-h-[18px] text-[11px] text-slate-700 truncate">
                        {room.occupied && (room.currentGuestName || room.currentBookingId) ? (
                          room.currentGuestName || room.currentBookingId
                        ) : room.cleaning && cleanEtaRem !== null ? (
                          <span className="font-mono tabular-nums text-sky-800">
                            ETA {formatDurationCompact(cleanEtaRem)}
                          </span>
                        ) : room.repairing && repairEtaRem !== null ? (
                          <span className="font-mono tabular-nums text-orange-800">
                            ETA {formatDurationCompact(repairEtaRem)}
                          </span>
                        ) : room.dirty && cleanRem !== null ? (
                          <span
                            className={`font-mono tabular-nums ${
                              cleanRem <= 45 ? 'font-semibold text-red-700' : 'text-amber-800'
                            }`}
                          >
                            SLA {formatDurationCompact(cleanRem)}
                          </span>
                        ) : room.blocked ? (
                          <span className="text-red-700">{room.blockReason || 'Restricted'}</span>
                        ) : room.needsRepair ? (
                          <span className="text-orange-800">Needs repair</span>
                        ) : room.status === 'unknown' ? (
                          <span className="text-slate-400">Awaiting API</span>
                        ) : (
                          <span className="text-slate-400">Available</span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
