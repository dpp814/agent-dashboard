import type { ApprovalRequest, DashboardSnapshot, HistoryDetail, HistoryProviderFilter, TaskHistory, WsMessage } from '@agent-monitor/shared';

const apiBase = import.meta.env.VITE_API_BASE ?? 'http://127.0.0.1:8787';
const wsBase = apiBase.replace(/^http/, 'ws');
const token = import.meta.env.VITE_AGENT_MONITOR_TOKEN ?? '';

const authHeaders = token ? { authorization: `Bearer ${token}` } : undefined;

export async function fetchSnapshot(
  search = '',
  limit = 50,
  offset = 0,
  provider: HistoryProviderFilter = 'all',
  sessionId = '',
  favoritesOnly = false,
  cwd = ''
): Promise<DashboardSnapshot> {
  const params = new URLSearchParams({
    search,
    limit: String(limit),
    offset: String(offset),
    provider
  });
  if (sessionId) params.set('sessionId', sessionId);
  if (favoritesOnly) params.set('favorites', '1');
  if (cwd) params.set('cwd', cwd);
  const response = await fetch(`${apiBase}/api/snapshot?${params.toString()}`, { headers: authHeaders });
  if (!response.ok) throw new Error(`Snapshot failed: ${response.status}`);
  return response.json();
}

export type { HistoryDetail, HistoryProviderFilter };

export async function fetchHistoryDetail(id: number): Promise<HistoryDetail> {
  const response = await fetch(`${apiBase}/api/history/${id}`, { headers: authHeaders });
  if (!response.ok) throw new Error(`History detail failed: ${response.status}`);
  return response.json();
}

export async function fetchSessionHistory(sessionId: string): Promise<TaskHistory[]> {
  const params = new URLSearchParams({ sessionId });
  const response = await fetch(`${apiBase}/api/history/session?${params.toString()}`, { headers: authHeaders });
  if (!response.ok) throw new Error(`Session history failed: ${response.status}`);
  return response.json();
}

export interface DeleteHistoryResult {
  deletedHistory: number;
  deletedEvents: number;
}

export async function deleteHistory(id: number): Promise<DeleteHistoryResult> {
  const response = await fetch(`${apiBase}/api/history/${id}`, { method: 'DELETE', headers: authHeaders });
  if (!response.ok) throw new Error(`History delete failed: ${response.status}`);
  return response.json();
}

export async function deleteHistoryBatch(ids: number[]): Promise<DeleteHistoryResult> {
  const response = await fetch(`${apiBase}/api/history/batch`, {
    method: 'DELETE',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ ids })
  });
  if (!response.ok) throw new Error(`History batch delete failed: ${response.status}`);
  return response.json();
}

export async function setHistoryFavorite(id: number, favorited: boolean): Promise<TaskHistory> {
  const params = new URLSearchParams({ favorited: favorited ? '1' : '0' });
  const response = await fetch(`${apiBase}/api/history/${id}/favorite?${params}`, {
    method: 'POST',
    headers: authHeaders
  });
  if (!response.ok) throw new Error(`History favorite failed: ${response.status}`);
  return response.json();
}

export async function deleteHistorySession(sessionId: string): Promise<DeleteHistoryResult> {
  const params = new URLSearchParams({ sessionId });
  const response = await fetch(`${apiBase}/api/history/session?${params}`, { method: 'DELETE', headers: authHeaders });
  if (!response.ok) throw new Error(`History session delete failed: ${response.status}`);
  return response.json();
}

export async function resolveApproval(id: string, action: 'approve' | 'reject'): Promise<ApprovalRequest> {
  const response = await fetch(`${apiBase}/api/approvals/${id}/${action}`, { method: 'POST', headers: authHeaders });
  if (!response.ok) throw new Error(`Approval update failed: ${response.status}`);
  return response.json();
}

export function connectWs(onMessage: (message: WsMessage) => void, onStatus: (connected: boolean) => void): () => void {
  let closed = false;
  let socket: WebSocket | undefined;
  let retry: number | undefined;

  const connect = () => {
    const wsUrl = new URL('/ws', wsBase);
    if (token) wsUrl.searchParams.set('token', token);
    socket = new WebSocket(wsUrl.toString());
    socket.onopen = () => onStatus(true);
    socket.onclose = () => {
      onStatus(false);
      if (!closed) retry = window.setTimeout(connect, 1500);
    };
    socket.onerror = () => onStatus(false);
    socket.onmessage = (event) => {
      try {
        onMessage(JSON.parse(event.data) as WsMessage);
      } catch {
        // Ignore malformed frames and keep the live connection open.
      }
    };
  };

  connect();

  return () => {
    closed = true;
    if (retry) window.clearTimeout(retry);
    socket?.close();
  };
}
