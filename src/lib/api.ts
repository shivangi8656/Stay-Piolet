import type { HotelSnapshot } from '../shared/types.ts';
import type { EvalCategoryId, EvalMode, EvaluationReport } from '../shared/evalTypes.ts';

export interface ApiActionResponse {
  ok: boolean;
  message: string;
  snapshot?: HotelSnapshot;
}

async function callJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    mode: 'same-origin',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json()) as T;
  return data;
}

export const stayPilotApi = {
  getState: () => callJson<HotelSnapshot>('/api/state'),
  start: () => callJson<ApiActionResponse>('/api/control/start', { method: 'POST' }),
  setAutoStart: (enabled: boolean) =>
    callJson<ApiActionResponse>('/api/control/auto-start', { method: 'POST', body: JSON.stringify({ enabled }) }),
  stop: () => callJson<ApiActionResponse>('/api/control/stop', { method: 'POST' }),
  sync: () => callJson<ApiActionResponse>('/api/control/sync', { method: 'POST' }),
  reset: () => callJson<ApiActionResponse>('/api/control/reset', { method: 'POST' }),
  setRulesOnly: (rulesOnly: boolean) =>
    callJson<ApiActionResponse>('/api/control/mode', {
      method: 'POST',
      body: JSON.stringify({ rulesOnly }),
    }),
  assign: (booking_id: string, room: string, allowRelocation = false) =>
    callJson<ApiActionResponse>('/api/actions/assign', {
      method: 'POST',
      body: JSON.stringify({ booking_id, room, allowRelocation }),
    }),
  clean: (room: string, force = false) =>
    callJson<ApiActionResponse>('/api/actions/clean', {
      method: 'POST',
      body: JSON.stringify({ room, force }),
    }),
  repair: (room: string, force = false) =>
    callJson<ApiActionResponse>('/api/actions/repair', {
      method: 'POST',
      body: JSON.stringify({ room, force }),
    }),
  reply: (message_id: string, text: string, topics: string[], escalate: boolean) =>
    callJson<ApiActionResponse>('/api/actions/reply', {
      method: 'POST',
      body: JSON.stringify({ message_id, text, topics, escalate }),
    }),
  blockRoom: (room: string, blocked: boolean, reason?: string) =>
    callJson<ApiActionResponse>('/api/actions/block-room', {
      method: 'POST',
      body: JSON.stringify({ room, blocked, reason }),
    }),
  resolveIncident: (noticeId: string) =>
    callJson<ApiActionResponse>(`/api/incidents/${encodeURIComponent(noticeId)}/resolve`, {
      method: 'POST',
    }),
  getEvalHistory: () =>
    callJson<{ ok: boolean; history: EvaluationReport[] }>('/api/eval/history'),
  runEvaluation: (opts: { mode?: EvalMode | 'both'; category?: EvalCategoryId; label?: string }) =>
    callJson<{ ok: boolean; report?: EvaluationReport; history?: EvaluationReport[]; message?: string }>(
      '/api/eval/run',
      {
        method: 'POST',
        body: JSON.stringify(opts),
      },
    ),
  evalExportUrl: (runId?: string) =>
    runId ? `/api/eval/export?runId=${encodeURIComponent(runId)}` : '/api/eval/export',
};
