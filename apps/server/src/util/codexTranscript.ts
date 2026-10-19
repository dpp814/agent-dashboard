import { closeSync, fstatSync, openSync, readdirSync, readlinkSync, readSync } from 'node:fs';
import type { AgentStatus } from '@agent-monitor/shared';

type Transcript = Pick<AgentStatus, 'providerInstanceId' | 'cwd' | 'status' | 'task' | 'currentTool' | 'startedAt' | 'updatedAt' | 'activeSince' | 'finishedAt' | 'lastResult'> & { turnStartedAt?: string };
interface Cursor { offset: number; state?: Transcript }

// Only associate files held by this process; cwd is not a session identifier.
export function codexTranscriptPaths(pid: number): string[] {
  try {
    const directory = `/proc/${pid}/fd`;
    return [...new Set(readdirSync(directory).flatMap((fd) => {
      try {
        const path = readlinkSync(`${directory}/${fd}`);
        return /\/rollout-[^/]+\.jsonl$/.test(path) ? [path] : [];
      } catch { return []; }
    }))];
  } catch { return []; }
}

export class CodexTranscriptReader {
  private cursors = new Map<string, Cursor>();

  retain(paths: Set<string>): void {
    for (const path of this.cursors.keys()) if (!paths.has(path)) this.cursors.delete(path);
  }

  read(path: string): Transcript | undefined {
    let fd: number | undefined;
    try {
      fd = openSync(path, 'r');
      const size = fstatSync(fd).size;
      let cursor = this.cursors.get(path);
      if (!cursor || size < cursor.offset) {
        cursor = { offset: 0 };
        this.cursors.set(path, cursor);
      }
      // Read incrementally, retaining incomplete JSONL records for the next poll.
      const buffer = Buffer.alloc(64 * 1024);
      let position = cursor.offset;
      let pending = Buffer.alloc(0);
      while (position < size) {
        const count = readSync(fd, buffer, 0, Math.min(buffer.length, size - position), position);
        if (!count) break;
        position += count;
        pending = Buffer.concat([pending, buffer.subarray(0, count)]);
        let start = 0;
        let end: number;
        while ((end = pending.indexOf(10, start)) !== -1) {
          const line = pending.subarray(start, end).toString('utf8');
          cursor.offset += end - start + 1;
          start = end + 1;
          try { cursor.state = reduceTranscript(cursor.state, JSON.parse(line)); } catch { /* Skip malformed records. */ }
        }
        pending = pending.subarray(start);
      }
      return cursor.state ? { ...cursor.state } : undefined;
    } catch { return undefined; }
    finally { if (fd !== undefined) closeSync(fd); }
  }
}

function reduceTranscript(state: Transcript | undefined, record: any): Transcript | undefined {
  const payload = record?.payload;
  const ts = record?.timestamp;
  if (!payload || typeof ts !== 'string' || !Number.isFinite(Date.parse(ts))) return state;
  if (record.type === 'session_meta') {
    if (typeof payload.id !== 'string') return state;
    // Internal guardian/subagent threads are not independent user sessions.
    if (payload.source && typeof payload.source === 'object' && payload.source.subagent) return undefined;
    return { providerInstanceId: payload.id, cwd: payload.cwd, startedAt: ts, updatedAt: ts, status: 'waiting_input' };
  }
  if (!state || record.type !== 'event_msg') return state;
  switch (payload.type) {
    case 'task_started':
      return { ...state, status: 'running', activeSince: ts, turnStartedAt: ts, updatedAt: ts, finishedAt: undefined, currentTool: undefined, task: undefined };
    case 'user_message':
      return { ...state, task: typeof payload.message === 'string' ? payload.message : state.task, updatedAt: ts };
    case 'task_complete':
    case 'task_completed':
    case 'turn_aborted':
      return { ...state, status: 'waiting_input', activeSince: undefined, currentTool: undefined, finishedAt: ts, updatedAt: ts,
        lastResult: typeof payload.last_agent_message === 'string' ? payload.last_agent_message : state.lastResult };
    case 'item_started':
    case 'item_completed': {
      const item = payload.item;
      if (item?.type === 'UserMessage' && Array.isArray(item.content)) {
        const task = item.content.filter((part: any) => typeof part.text === 'string').map((part: any) => part.text).join('\n');
        return { ...state, task: task || state.task, updatedAt: ts };
      }
      if (item && ['CommandExecution', 'McpToolCall', 'DynamicToolCall', 'WebSearch', 'FileChange'].includes(item.type)) {
        return { ...state, updatedAt: ts,
          currentTool: payload.type === 'item_started' ? String(item.tool ?? item.type) : undefined };
      }
      return state;
    }
    default:
      return state;
  }
}
