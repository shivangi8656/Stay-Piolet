import { useState } from 'react';
import { ALLOWED_TOPICS, type HotelSnapshot, type MessageTopic } from '../shared/types.ts';
import { normalizeHotelTimeDisplay } from '../shared/time.ts';

interface IncidentPanelProps {
  snapshot: HotelSnapshot;
  busy: boolean;
  onResolveIncident: (noticeId: string) => void;
  onAssign: (bookingId: string, room: string, allowRelocation: boolean) => void;
  onClean: (room: string, force: boolean) => void;
  onRepair: (room: string, force: boolean) => void;
  onReply: (messageId: string, text: string, topics: string[], escalate: boolean) => void;
}

export function IncidentPanel({
  snapshot,
  busy,
  onResolveIncident,
  onAssign,
  onClean,
  onRepair,
  onReply,
}: IncidentPanelProps) {
  const [assignBookingId, setAssignBookingId] = useState('');
  const [assignRoom, setAssignRoom] = useState('101');
  const [allowRelocation, setAllowRelocation] = useState(false);

  const [cleanRoom, setCleanRoom] = useState('101');
  const [repairRoom, setRepairRoom] = useState('101');

  const [replyMsgId, setReplyMsgId] = useState('');
  const [replyText, setReplyText] = useState('');
  const [replyTopics, setReplyTopics] = useState<MessageTopic[]>(['question']);

  const toggleTopic = (topic: MessageTopic) => {
    setReplyTopics((prev) =>
      prev.includes(topic) ? prev.filter((t) => t !== topic) : [...prev, topic],
    );
  };

  return (
    <div className="space-y-6">
      {/* Critical Incident Response Panel */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="pb-4 border-b border-slate-100">
          <h2 className="font-display text-base font-semibold text-slate-900">
            Critical Incident Response
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Plain-English notices are parsed dynamically into validated actions using documented hotel API capabilities only.
          </p>
        </div>

        {snapshot.incidents.length === 0 ? (
          <p className="text-sm text-slate-500 py-6">
            No operational notices received yet. Unexpected mid-day notices will appear here immediately with an extracted action plan and verification checklist.
          </p>
        ) : (
          <div className="space-y-4 mt-4">
            {snapshot.incidents.map((incident) => (
              <div
                key={incident.noticeId}
                className={`rounded-md border p-4 space-y-3 ${
                  incident.status === 'resolved'
                    ? 'border-slate-200 bg-slate-50/70'
                    : incident.status === 'verified_hold'
                      ? 'border-green-200 bg-green-50/50'
                      : incident.severity === 'critical'
                        ? 'border-red-200 bg-red-50/50'
                        : 'border-amber-200 bg-amber-50/50'
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <span
                        className={`font-semibold uppercase tracking-wide ${
                          incident.status === 'verified_hold'
                            ? 'text-green-700'
                            : incident.severity === 'critical'
                              ? 'text-red-700'
                              : incident.severity === 'warning'
                                ? 'text-amber-800'
                                : 'text-slate-700'
                        }`}
                      >
                        {incident.status === 'verified_hold' ? 'verified hold' : incident.severity}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono text-slate-600">
                        {incident.noticeId} at {normalizeHotelTimeDisplay(incident.receivedAt)}
                      </span>
                      {incident.deadline && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono font-semibold text-red-700">
                            Deadline {normalizeHotelTimeDisplay(incident.deadline)}
                          </span>
                        </>
                      )}
                      {incident.holdUntil && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono text-slate-700">
                            Hold until {normalizeHotelTimeDisplay(incident.holdUntil)}
                          </span>
                        </>
                      )}
                      <span aria-hidden="true">·</span>
                      <span className="text-slate-600 capitalize">
                        Plan: {incident.planSource.replace('_', ' ')}
                      </span>
                    </div>
                    <h3 className="font-display text-sm font-semibold text-slate-900 mt-1">
                      {incident.summary}
                    </h3>
                  </div>

                  {incident.status !== 'resolved' ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onResolveIncident(incident.noticeId)}
                      className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 whitespace-nowrap"
                    >
                      Mark Resolved
                    </button>
                  ) : (
                    <span className="text-xs font-semibold text-green-700">Resolved</span>
                  )}
                </div>

                <div className="rounded bg-white border border-slate-200 px-3 py-2 text-xs text-slate-700">
                  {incident.text}
                </div>

                <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-slate-600">
                  <span>
                    Rooms:{' '}
                    <strong className="font-mono text-slate-900">
                      {incident.affectedRooms.length > 0 ? incident.affectedRooms.join(', ') : 'None specified'}
                    </strong>
                  </span>
                  <span>
                    Floors:{' '}
                    <strong className="font-mono text-slate-900">
                      {incident.affectedFloors.length > 0 ? incident.affectedFloors.join(', ') : 'None specified'}
                    </strong>
                  </span>
                  <span>
                    Status:{' '}
                    <strong
                      className={`capitalize ${
                        incident.status === 'verified_hold' ? 'text-green-700' : 'text-slate-900'
                      }`}
                    >
                      {incident.status === 'verified_hold'
                        ? 'Verified (Hold)'
                        : incident.status.replace('_', ' ')}
                    </strong>
                  </span>
                  {incident.latestFeasibleStart && (
                    <span>
                      Latest start:{' '}
                      <strong className="font-mono text-slate-900">
                        {normalizeHotelTimeDisplay(incident.latestFeasibleStart)}
                      </strong>
                    </span>
                  )}
                  {incident.prohibitedOperations && incident.prohibitedOperations.length > 0 && (
                    <span>
                      Restricted:{' '}
                      <strong className="text-slate-900">
                        {incident.prohibitedOperations.join(', ')}
                      </strong>
                    </span>
                  )}
                </div>

                {incident.roomObjectives && incident.roomObjectives.length > 0 && (
                  <div className="space-y-1.5 pt-2 border-t border-slate-200/70">
                    <div className="text-xs font-semibold text-slate-700">
                      Room Verification ({incident.roomObjectives.filter((o) => o.satisfied).length}/
                      {incident.roomObjectives.length} ready)
                    </div>
                    <ul className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                      {incident.roomObjectives.map((obj) => (
                        <li
                          key={obj.room}
                          className="flex items-baseline justify-between gap-2 text-xs bg-white border border-slate-200 rounded px-3 py-1.5"
                        >
                          <div className="min-w-0">
                            <span className="font-mono font-semibold text-slate-900 mr-2">
                              Room {obj.room}
                            </span>
                            <span className="text-slate-500">
                              {obj.requiredStates.map((s) => s.replace(/_/g, ' ')).join(', ')}
                            </span>
                            {obj.blocker && (
                              <div className="text-red-700 mt-0.5">{obj.blocker}</div>
                            )}
                          </div>
                          <span
                            className={`font-semibold whitespace-nowrap ${
                              obj.satisfied ? 'text-green-700' : 'text-amber-800'
                            }`}
                          >
                            {obj.satisfied ? 'Verified' : 'Pending'}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {incident.requiresManualIntervention && incident.manualAlertReason && (
                  <div className="rounded border border-red-200 bg-white px-3 py-2 text-xs text-red-800">
                    <strong>Operator Review Needed:</strong> {incident.manualAlertReason}
                  </div>
                )}

                <div className="space-y-1.5 pt-2 border-t border-slate-200/70">
                  <div className="text-xs font-semibold text-slate-700">Validated Action Plan</div>
                  <ul className="space-y-1.5">
                    {incident.actions.map((step) => (
                      <li
                        key={step.stepId}
                        className="flex flex-wrap items-baseline justify-between gap-2 text-xs bg-white border border-slate-200 rounded px-3 py-2"
                      >
                        <div>
                          <span className="font-mono text-slate-500 mr-2">{step.order}.</span>
                          <span className="font-medium text-slate-900">{step.description}</span>
                          {step.validationMessage && (
                            <span className="text-slate-500 ml-2">({step.validationMessage})</span>
                          )}
                          {step.resultMessage && (
                            <div className="text-slate-500 mt-0.5">{step.resultMessage}</div>
                          )}
                        </div>
                        <span
                          className={`font-semibold capitalize whitespace-nowrap ${
                            step.status === 'verified' || step.status === 'executed'
                              ? 'text-green-700'
                              : step.status === 'needs_manual' || step.status === 'failed'
                                ? 'text-red-700'
                                : 'text-amber-800'
                          }`}
                        >
                          {step.status.replace('_', ' ')}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Emergency Manual Intervention Panel */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="pb-4 border-b border-slate-100">
          <h2 className="font-display text-base font-semibold text-slate-900">
            Emergency Manual Intervention Controls
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            All manual commands share the global rate limiter (&lt; 5 req/s) and pre-flight Decision Validator.
          </p>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mt-4">
          {/* Manual Assign */}
          <div className="space-y-2.5 pb-4 lg:pb-0 lg:pr-6 lg:border-r border-b lg:border-b-0 border-slate-100">
            <h3 className="text-sm font-semibold text-slate-900">POST /assign</h3>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                value={assignBookingId}
                onChange={(e) => setAssignBookingId(e.target.value)}
                placeholder="booking_id"
                className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-mono text-slate-900"
              />
              <select
                value={assignRoom}
                onChange={(e) => setAssignRoom(e.target.value)}
                className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-mono text-slate-900"
              >
                {snapshot.rooms.map((r) => (
                  <option key={r.room} value={r.room}>
                    {r.room} ({r.roomType}, {r.status})
                  </option>
                ))}
              </select>
            </div>
            <label className="flex items-center gap-2 text-xs text-slate-600">
              <input
                type="checkbox"
                checked={allowRelocation}
                onChange={(e) => setAllowRelocation(e.target.checked)}
              />
              Allow guest relocation (override existing assignment)
            </label>
            <button
              type="button"
              disabled={busy || !assignBookingId.trim()}
              onClick={() => onAssign(assignBookingId.trim(), assignRoom, allowRelocation)}
              className="rounded-md bg-[#1E3A5F] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#162d4b] disabled:opacity-50"
            >
              Execute Assign
            </button>
          </div>

          {/* Manual Clean & Repair */}
          <div className="space-y-4">
            <div className="space-y-2">
              <h3 className="text-sm font-semibold text-slate-900">POST /clean</h3>
              <div className="flex gap-2">
                <select
                  value={cleanRoom}
                  onChange={(e) => setCleanRoom(e.target.value)}
                  className="flex-1 rounded-md border border-slate-300 px-3 py-1.5 text-xs font-mono text-slate-900"
                >
                  {snapshot.rooms.map((r) => (
                    <option key={r.room} value={r.room}>
                      {r.room} ({r.status})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onClean(cleanRoom, true)}
                  className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50"
                >
                  Dispatch Cleaner
                </button>
              </div>
            </div>

            <div className="space-y-2">
              <h3 className="text-sm font-semibold text-slate-900">POST /repair</h3>
              <div className="flex gap-2">
                <select
                  value={repairRoom}
                  onChange={(e) => setRepairRoom(e.target.value)}
                  className="flex-1 rounded-md border border-slate-300 px-3 py-1.5 text-xs font-mono text-slate-900"
                >
                  {snapshot.rooms.map((r) => (
                    <option key={r.room} value={r.room}>
                      {r.room} ({r.status})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onRepair(repairRoom, true)}
                  className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-50"
                >
                  Dispatch Repair
                </button>
              </div>
            </div>
          </div>

          {/* Manual Reply */}
          <div className="lg:col-span-2 pt-4 border-t border-slate-100 space-y-2.5">
            <h3 className="text-sm font-semibold text-slate-900">POST /reply</h3>
            <div className="grid grid-cols-1 md:grid-cols-[200px_1fr] gap-2">
              <input
                type="text"
                value={replyMsgId}
                onChange={(e) => setReplyMsgId(e.target.value)}
                placeholder="message_id"
                className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-mono text-slate-900"
              />
              <input
                type="text"
                value={replyText}
                onChange={(e) => setReplyText(e.target.value)}
                placeholder="Concise, professional reply (never promise refunds or unconfirmed completions)"
                className="rounded-md border border-slate-300 px-3 py-1.5 text-xs text-slate-900"
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1.5">
                {ALLOWED_TOPICS.map((t) => {
                  const active = replyTopics.includes(t);
                  return (
                    <button
                      key={t}
                      type="button"
                      onClick={() => toggleTopic(t)}
                      className={`px-2 py-0.5 text-[11px] rounded border ${
                        active
                          ? 'border-[#1E3A5F] bg-[#1E3A5F] text-white'
                          : 'border-slate-300 text-slate-600'
                      }`}
                    >
                      {t}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                disabled={busy || !replyMsgId.trim() || !replyText.trim()}
                onClick={() => {
                  const esc = replyTopics.includes('refund') || replyTopics.includes('safety');
                  onReply(replyMsgId.trim(), replyText.trim(), replyTopics, esc);
                  setReplyText('');
                }}
                className="rounded-md bg-[#1E3A5F] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#162d4b] disabled:opacity-50"
              >
                Send Reply
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
