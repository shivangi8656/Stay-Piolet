import { useState } from 'react';
import {
  ALLOWED_TOPICS,
  type GuestMessage,
  type HotelSnapshot,
  type MessageTopic,
} from '../shared/types.ts';
import { diffHotelMinutes, formatDurationCompact, normalizeHotelTimeDisplay } from '../shared/time.ts';

interface InboxMaintenanceViewProps {
  snapshot: HotelSnapshot;
  busy: boolean;
  onReply: (messageId: string, text: string, topics: string[], escalate: boolean) => void;
  onDispatchRepair: (room: string, force: boolean) => void;
  onDispatchClean: (room: string, force: boolean) => void;
}

export function InboxMaintenanceView({
  snapshot,
  busy,
  onReply,
  onDispatchRepair,
  onDispatchClean,
}: InboxMaintenanceViewProps) {
  const [topicFilter, setTopicFilter] = useState<'all' | 'unanswered' | 'escalated' | MessageTopic>('all');
  const [selectedMsgId, setSelectedMsgId] = useState<string | null>(null);
  const [draftText, setDraftText] = useState('');
  const [draftTopics, setDraftTopics] = useState<MessageTopic[]>([]);

  const { messages, maintenanceTickets, activeCleaningJobs, completedCleaningJobs, activeRepairJob, hotelTime } =
    snapshot;

  const filteredMessages = messages.filter((m) => {
    if (topicFilter === 'unanswered') return !m.replied;
    if (topicFilter === 'escalated') return m.escalate || m.replyEscalate;
    if (topicFilter !== 'all') return m.topics.includes(topicFilter) || (m.replyTopics ?? []).includes(topicFilter);
    return true;
  });

  const activeMessage: GuestMessage | undefined =
    messages.find((m) => m.messageId === selectedMsgId) ?? filteredMessages[0];

  const handleSelectMessage = (msg: GuestMessage) => {
    setSelectedMsgId(msg.messageId);
    setDraftText(msg.replyText || msg.analysis?.suggestedReply || '');
    setDraftTopics(msg.replyTopics || msg.topics);
  };

  const toggleDraftTopic = (topic: MessageTopic) => {
    setDraftTopics((prev) =>
      prev.includes(topic) ? prev.filter((t) => t !== topic) : [...prev, topic],
    );
  };

  const computedEscalate = draftTopics.includes('refund') || draftTopics.includes('safety');

  return (
    <div className="space-y-6">
      {/* Guest Communication Inbox */}
      <div className="bg-white border border-slate-200 rounded-lg p-5">
        <div className="pb-4 border-b border-slate-100">
          <h2 className="font-display text-base font-semibold text-slate-900">
            Guest Communication Inbox
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Reply once per message · Safety SLA 30m · Normal SLA 2h · Escalate strictly for refund or safety.
          </p>
        </div>

        {/* Topic Filters */}
        <div className="flex flex-wrap items-center gap-1 bg-slate-100 p-1 rounded-md mt-4">
          {(['all', 'unanswered', 'escalated', ...ALLOWED_TOPICS] as const).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setTopicFilter(t)}
              className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                topicFilter === t ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {t.replace('_', ' ')}
            </button>
          ))}
        </div>

        {filteredMessages.length === 0 ? (
          <p className="text-sm text-slate-500 py-6">No guest messages match this filter.</p>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-[360px_1fr] gap-5 mt-4">
            {/* Message List */}
            <ul className="divide-y divide-slate-100 border border-slate-200 rounded-md max-h-[440px] overflow-y-auto">
              {filteredMessages.map((msg) => {
                const isActive = activeMessage?.messageId === msg.messageId;
                const rem = diffHotelMinutes(hotelTime, msg.deadline);
                return (
                  <li key={msg.messageId}>
                    <button
                      type="button"
                      onClick={() => handleSelectMessage(msg)}
                      className={`w-full text-left px-4 py-3 transition-colors ${
                        isActive ? 'bg-slate-100' : 'bg-white hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-baseline justify-between gap-2 text-xs">
                        <span className="font-semibold text-slate-900 truncate">
                          {msg.guestName || msg.room || msg.messageId}
                        </span>
                        <span
                          className={`font-mono tabular-nums shrink-0 ${
                            msg.replied
                              ? 'text-green-700'
                              : msg.isSafety
                                ? 'font-semibold text-red-700'
                                : 'text-amber-800'
                          }`}
                        >
                          {msg.replied ? 'Replied' : formatDurationCompact(rem)}
                        </span>
                      </div>
                      <p className="text-xs text-slate-600 line-clamp-2 mt-1">{msg.text}</p>
                      <div className="text-[11px] text-slate-500 mt-1.5">
                        {msg.topics.join(' · ')}
                        {msg.escalate ? ' · escalate=true' : ''}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>

            {/* Message Detail & Reply Composer */}
            {activeMessage && (
              <div className="border border-slate-200 rounded-md p-4 space-y-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2 pb-3 border-b border-slate-100">
                  <div>
                    <h3 className="font-display text-sm font-semibold text-slate-900">
                      {activeMessage.guestName || 'Guest'}
                      {activeMessage.room ? ` · Room ${activeMessage.room}` : ''}
                    </h3>
                    <div className="text-xs text-slate-500 font-mono tabular-nums">
                      {activeMessage.messageId} · Received {normalizeHotelTimeDisplay(activeMessage.receivedAt)} · SLA{' '}
                      {normalizeHotelTimeDisplay(activeMessage.deadline)}
                    </div>
                  </div>
                  <span
                    className={`text-xs font-semibold ${
                      activeMessage.replied
                        ? 'text-green-700'
                        : activeMessage.isSafety
                          ? 'text-red-700'
                          : 'text-amber-800'
                    }`}
                  >
                    {activeMessage.replied
                      ? `Sent at ${normalizeHotelTimeDisplay(activeMessage.replySentAt)}`
                      : activeMessage.isSafety
                        ? 'Urgent Safety (30m SLA)'
                        : 'Pending Reply (2h SLA)'}
                  </span>
                </div>

                <div className="rounded-md bg-slate-50 border border-slate-200 p-3 text-sm text-slate-800">
                  {activeMessage.text}
                </div>

                {activeMessage.analysis?.reasoning && (
                  <p className="text-xs text-slate-600">
                    <span className="font-semibold text-slate-800">Assessment:</span>{' '}
                    {activeMessage.analysis.reasoning}
                  </p>
                )}

                {activeMessage.replied ? (
                  <div className="space-y-2 pt-2 border-t border-slate-100">
                    <div className="text-xs font-semibold text-green-700">
                      Single reply dispatched ({activeMessage.replySource?.replace('_', ' ') ?? 'sent'})
                    </div>
                    <p className="text-sm text-slate-700 bg-green-50/60 border border-green-200 rounded-md p-3">
                      {activeMessage.replyText}
                    </p>
                    <div className="text-xs text-slate-600">
                      Topics: {(activeMessage.replyTopics ?? activeMessage.topics).join(', ')} · Escalated:{' '}
                      <strong>{String(activeMessage.replyEscalate ?? activeMessage.escalate)}</strong>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3 pt-2 border-t border-slate-100">
                    <div>
                      <div className="text-xs font-medium text-slate-700 mb-1.5">
                        Allowed Topics (select all that apply)
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {ALLOWED_TOPICS.map((topic) => {
                          const selected =
                            (selectedMsgId === activeMessage.messageId
                              ? draftTopics
                              : activeMessage.topics
                            ).includes(topic);
                          return (
                            <button
                              key={topic}
                              type="button"
                              onClick={() => {
                                if (selectedMsgId !== activeMessage.messageId) {
                                  setSelectedMsgId(activeMessage.messageId);
                                  setDraftText(activeMessage.analysis?.suggestedReply || '');
                                  const next = activeMessage.topics.includes(topic)
                                    ? activeMessage.topics.filter((t) => t !== topic)
                                    : [...activeMessage.topics, topic];
                                  setDraftTopics(next);
                                } else {
                                  toggleDraftTopic(topic);
                                }
                              }}
                              className={`px-2.5 py-1 text-xs rounded border transition-colors ${
                                selected
                                  ? 'border-[#1E3A5F] bg-[#1E3A5F] text-white font-medium'
                                  : 'border-slate-300 bg-white text-slate-600 hover:bg-slate-50'
                              }`}
                            >
                              {topic}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <textarea
                      rows={4}
                      value={
                        selectedMsgId === activeMessage.messageId
                          ? draftText
                          : activeMessage.analysis?.suggestedReply || ''
                      }
                      onChange={(e) => {
                        if (selectedMsgId !== activeMessage.messageId) {
                          setSelectedMsgId(activeMessage.messageId);
                          setDraftTopics(activeMessage.topics);
                        }
                        setDraftText(e.target.value);
                      }}
                      className="w-full rounded-md border border-slate-300 p-3 text-sm text-slate-900 focus:border-[#1E3A5F] focus:outline-none focus:ring-1 focus:ring-[#1E3A5F]"
                    />

                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <span className="text-xs text-slate-600">
                        Policy escalation:{' '}
                        <strong
                          className={
                            (selectedMsgId === activeMessage.messageId ? computedEscalate : activeMessage.escalate)
                              ? 'text-red-700'
                              : 'text-slate-800'
                          }
                        >
                          {String(
                            selectedMsgId === activeMessage.messageId ? computedEscalate : activeMessage.escalate,
                          )}
                        </strong>
                        {' '}(refund or safety only)
                      </span>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          const text =
                            selectedMsgId === activeMessage.messageId
                              ? draftText
                              : activeMessage.analysis?.suggestedReply || '';
                          const topics =
                            selectedMsgId === activeMessage.messageId ? draftTopics : activeMessage.topics;
                          const esc = topics.includes('refund') || topics.includes('safety');
                          onReply(activeMessage.messageId, text, topics, esc);
                        }}
                        className="rounded-md bg-[#1E3A5F] px-4 py-2 text-xs font-semibold text-white hover:bg-[#162d4b] disabled:opacity-50"
                      >
                        Send Validated Reply
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Housekeeping & Maintenance Resource Timelines */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Maintenance */}
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="flex items-baseline justify-between gap-2 pb-3 border-b border-slate-100">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900">
                Maintenance Queue
              </h2>
              <p className="text-xs text-slate-500">1 technician · 45m repair · 2h dispatch SLA</p>
            </div>
            <span className="font-mono text-xs tabular-nums text-slate-600">
              {activeRepairJob ? '1/1 busy' : '0/1 busy'}
            </span>
          </div>
          {maintenanceTickets.length === 0 ? (
            <p className="text-sm text-slate-500 py-5">No equipment faults reported yet.</p>
          ) : (
            <ul className="divide-y divide-slate-100 mt-1">
              {maintenanceTickets.map((t) => (
                <li key={t.ticketId} className="py-3 text-xs flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-semibold text-slate-900">
                      Room {t.room} ·{' '}
                      <span
                        className={`capitalize ${
                          t.severity === 'safety'
                            ? 'text-red-700'
                            : t.status === 'completed'
                              ? 'text-green-700'
                              : 'text-amber-800'
                        }`}
                      >
                        {t.severity === 'safety' ? 'Safety' : t.status.replace('_', ' ')}
                      </span>
                    </div>
                    <p className="text-slate-600 mt-0.5">{t.issue}</p>
                    <div className="font-mono text-slate-500 tabular-nums mt-0.5">
                      Reported {normalizeHotelTimeDisplay(t.reportedAt)} · Due {normalizeHotelTimeDisplay(t.deadline)}
                      {t.eta && t.status === 'in_progress' ? ` · ETA ${normalizeHotelTimeDisplay(t.eta)}` : ''}
                    </div>
                  </div>
                  {t.status === 'pending' && (
                    <button
                      type="button"
                      disabled={busy || Boolean(activeRepairJob)}
                      onClick={() => onDispatchRepair(t.room, true)}
                      className="rounded border border-slate-300 px-2.5 py-1 text-xs font-semibold text-slate-800 hover:bg-slate-50 whitespace-nowrap shrink-0 disabled:opacity-45"
                    >
                      Dispatch
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Housekeeping */}
        <div className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="flex items-baseline justify-between gap-2 pb-3 border-b border-slate-100">
            <div>
              <h2 className="font-display text-base font-semibold text-slate-900">
                Housekeeping Timeline
              </h2>
              <p className="text-xs text-slate-500">2 cleaners · 30m clean · 4h checkout SLA</p>
            </div>
            <span className="font-mono text-xs tabular-nums text-slate-600">
              {activeCleaningJobs.length}/2 active
            </span>
          </div>

          <div className="mt-3 space-y-2">
            {activeCleaningJobs.length === 0 ? (
              <p className="text-xs text-slate-500 py-2">Both cleaners are currently idle.</p>
            ) : (
              activeCleaningJobs.map((j) => (
                <div key={j.jobId} className="rounded border border-sky-200 bg-sky-50/70 px-3 py-2 text-xs">
                  <div className="flex justify-between font-semibold text-slate-900">
                    <span>Cleaning Room {j.room}</span>
                    <span className="font-mono tabular-nums text-sky-800">
                      ETA {normalizeHotelTimeDisplay(j.eta)}
                    </span>
                  </div>
                  <div className="text-slate-600 mt-0.5">{j.reason}</div>
                </div>
              ))
            )}
          </div>

          <div className="mt-4 pt-3 border-t border-slate-100">
            <h3 className="text-xs font-semibold text-slate-700 mb-2">Dirty Rooms Pending Clean</h3>
            {snapshot.rooms.filter((r) => r.dirty && !r.cleaning).length === 0 ? (
              <p className="text-xs text-slate-500">No dirty rooms awaiting housekeeping.</p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {snapshot.rooms
                  .filter((r) => r.dirty && !r.cleaning)
                  .map((r) => (
                    <li key={r.room} className="py-2 flex items-center justify-between gap-2 text-xs">
                      <div>
                        <span className="font-mono font-semibold text-slate-900">Room {r.room}</span>
                        <span className="text-slate-500"> · {r.roomType}</span>
                        {r.cleanDeadline && (
                          <span className="font-mono tabular-nums text-amber-800">
                            {' '}· Due {normalizeHotelTimeDisplay(r.cleanDeadline)}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={busy || r.occupied || activeCleaningJobs.length >= 2}
                        onClick={() => onDispatchClean(r.room, false)}
                        className="rounded border border-slate-300 px-2.5 py-1 text-xs font-semibold text-slate-800 hover:bg-slate-50 disabled:opacity-45"
                      >
                        Clean
                      </button>
                    </li>
                  ))}
              </ul>
            )}
          </div>

          {completedCleaningJobs.length > 0 && (
            <div className="mt-4 pt-3 border-t border-slate-100 text-xs text-slate-500">
              Completed cleans this session:{' '}
              <span className="font-mono tabular-nums text-slate-800">{completedCleaningJobs.length}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
