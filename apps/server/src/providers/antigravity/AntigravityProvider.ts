import { existsSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { AgentStatus, TaskHistory } from '@agent-monitor/shared';
import type { AgentProvider } from '../AgentProvider.js';
import type { AppDatabase } from '../../db/Database.js';
import { serverConfig } from '../../config.js';
import { stableId } from '../../util/ids.js';
import { listLinuxProcesses } from '../../util/ps.js';
import { readTurns, type Turn } from './transcript.js';

const home = join(homedir(), '.gemini', 'antigravity-cli');
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

interface Session {
  id: string;
  cwd?: string;
  version: string;
  latest?: Turn;
  pending?: Turn[];
}

export class AntigravityProvider implements AgentProvider {
  readonly type = 'antigravity' as const;
  private agents = new Map<string, AgentStatus>();
  private sessions = new Map<string, Session>();

  async discover(): Promise<AgentStatus[]> {
    if (process.platform !== 'linux' || !existsSync(home)) {
      this.agents.clear();
      this.sessions.clear();
      return [];
    }

    const rows = (await listLinuxProcesses()).filter(row =>
      !/^[TtZ]/.test(row.stat ?? '') &&
      /^(?:\S*\/)?agy(?:$|\s+-)/.test(row.command) &&
      !/\s(?:--help|--version|--hub)(?:\s|$)/.test(row.command)
    );
    this.refreshSessions();
    const processes = rows.map(row => ({
      row,
      cwd: readLink(`/proc/${row.pid}/cwd`),
      sessionId: openSession(row.pid) ?? row.command.match(/\s(?:-r|--resume|--conversation)[=\s]+(\S+)/)?.[1]
    }));
    const claimed = new Set(processes.map(p => p.sessionId));
    const agents = new Map<string, AgentStatus>();
    for (const { row, cwd, sessionId } of processes) {
      // Never assign an old task to a fresh prompt in the same workspace.
      const session = sessionId ? this.sessions.get(sessionId) : [...this.sessions.values()]
        .filter(s => cwd && s.cwd === cwd && !claimed.has(s.id) && s.latest &&
          s.latest.started >= (row.startedAt ?? Date.now()) - 2000)
        .sort((a, b) => b.latest!.started - a.latest!.started)[0];
      if (session) claimed.add(session.id);
      const providerInstanceId = session?.id ?? String(row.pid);
      const id = stableId(this.type, providerInstanceId);
      const turn = session?.latest;
      const activeSince = turn && !turn.ended ? new Date(turn.started).toISOString() : undefined;
      agents.set(id, {
        id, provider: this.type, providerInstanceId, pid: row.pid,
        name: `Antigravity ${providerInstanceId.slice(0, 8)}`,
        cwd: cwd ?? session?.cwd,
        status: activeSince ? 'running' : 'waiting_input',
        task: turn?.task,
        activeSince,
        startedAt: this.agents.get(id)?.startedAt ?? new Date(row.startedAt ?? Date.now()).toISOString(),
        updatedAt: new Date().toISOString()
      });
    }
    this.agents = agents;
    return [...agents.values()];
  }

  private refreshSessions(): void {
    const index = join(home, 'conversation_summaries.db');
    if (!existsSync(index)) {
      this.sessions.clear();
      return;
    }
    const db = new DatabaseSync(index, { readOnly: true });
    try {
      const sessions = new Map<string, Session>();
      const rows = db.prepare(`
        SELECT conversation_id, workspace_uris FROM conversation_summaries
        WHERE parent_conversation_id = ''
      `).all();
      for (const row of rows) {
        const id = String(row.conversation_id);
        if (!uuid.test(id)) continue;
        const path = join(home, 'conversations', id + '.db');
        const previous = this.sessions.get(id);
        try {
          const file = statSync(path, { throwIfNoEntry: false });
          if (!file) continue;
          // The summary can lag behind the last answer. Check both SQLite files.
          const wal = statSync(path + '-wal', { throwIfNoEntry: false });
          const version = `${file.mtimeMs}:${wal?.mtimeMs}:${wal?.size}`;
          if (previous?.version === version) {
            sessions.set(id, previous);
            continue;
          }
          const uri = JSON.parse(String(row.workspace_uris) || '[]')?.[0];
          const cwd = typeof uri === 'string' && uri.startsWith('file:') ? fileURLToPath(uri) : undefined;
          const pending = readTurns(path);
          sessions.set(id, { id, cwd, version, latest: pending.at(-1), pending });
        } catch {
          // A busy or partially written conversation can be retried next poll.
          if (previous) sessions.set(id, previous);
        }
      }
      this.sessions = sessions;
    } finally {
      db.close();
    }
  }

  syncHistory(db: AppDatabase): TaskHistory[] {
    const inserted: TaskHistory[] = [];
    const cutoff = serverConfig.historyDays > 0 ? Date.now() - serverConfig.historyDays * 86400000 : 0;
    for (const session of this.sessions.values()) {
      if (!session.pending) continue;
      const agentId = stableId(this.type, session.id);
      const identity = { agentId, provider: this.type, providerInstanceId: session.id };
      for (const turn of session.pending) {
        if (!turn.answer || !turn.ended || turn.ended < cutoff) continue;
        const startedAt = new Date(turn.started).toISOString();
        const endedAt = new Date(turn.ended).toISOString();
        if (db.hasSyncedProviderHistoryTurn(this.type, session.id, startedAt)) continue;
        const task = turn.task;
        const result = turn.answer;
        const history = db.insertHistory({
          ...identity, cwd: session.cwd, task, resultSummary: result, startedAt, endedAt,
          durationMs: turn.ended - turn.started, finalStatus: 'finished'
        });
        db.insertEventIfMissing({ ...identity, type: 'started', ts: startedAt, payload: { task, directory: session.cwd } });
        db.insertEventIfMissing({ ...identity, type: 'finished', ts: endedAt, payload: { task, result } });
        db.markProviderHistoryTurnSynced(this.type, session.id, startedAt);
        inserted.push(history);
      }
      session.pending = undefined;
    }
    return inserted;
  }

  async getStatus(id: string) {
    return this.agents.get(id);
  }

  async subscribe() {
    return () => {};
  }
}

function readLink(path: string): string | undefined {
  try {
    return readlinkSync(path);
  } catch {
    return undefined;
  }
}

// Lock files survive exit. Only trust a descriptor actually open in this process.
function openSession(pid: number): string | undefined {
  const dir = `/proc/${pid}/fd`;
  const prefix = join(home, 'presence') + '/';
  try {
    for (const fd of readdirSync(dir)) {
      const target = readLink(join(dir, fd));
      if (!target?.startsWith(prefix) || !target.endsWith('.lock')) continue;
      const id = target.slice(prefix.length, -5);
      if (uuid.test(id)) return id;
    }
  } catch {
    // The process may have exited during discovery.
  }
}
