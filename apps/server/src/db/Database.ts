import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentEvent, AgentStatus, ApprovalRequest, DashboardStats, HistoryProviderFilter, TaskHistory } from '@agent-monitor/shared';
import { serverConfig } from '../config.js';
import { cleanTaskText } from '../util/taskText.js';

export class AppDatabase {
  private db = new DatabaseSync(join(serverConfig.dataDir, 'agent-monitor.sqlite'));

  constructor() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        provider_instance_id TEXT NOT NULL,
        name TEXT NOT NULL,
        cwd TEXT,
        pid INTEGER,
        status TEXT NOT NULL,
        task TEXT,
        current_tool TEXT,
        waiting_for TEXT,
        last_result TEXT,
        active_since TEXT,
        started_at TEXT,
        updated_at TEXT NOT NULL,
        finished_at TEXT,
        metadata_json TEXT
      );

      CREATE TABLE IF NOT EXISTS agent_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        provider_instance_id TEXT NOT NULL,
        type TEXT NOT NULL,
        ts TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approval_requests (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        summary TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS task_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        provider_instance_id TEXT,
        task TEXT,
        started_at TEXT,
        ended_at TEXT,
        duration_ms INTEGER,
        final_status TEXT NOT NULL,
        result_summary TEXT
      );

      CREATE TABLE IF NOT EXISTS provider_history_sync (
        provider TEXT NOT NULL,
        provider_instance_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        PRIMARY KEY (provider, provider_instance_id, started_at)
      );
    `);
    this.addColumnIfMissing('agents', 'active_since', 'TEXT');
    this.addColumnIfMissing('task_history', 'provider_instance_id', 'TEXT');
    this.addColumnIfMissing('task_history', 'cwd', 'TEXT');
    this.addColumnIfMissing('task_history', 'favorited', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumnIfMissing('task_history', 'favorited_at', 'TEXT');
    this.dedupeCompletionHistory();
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_task_history_agent_ended
      ON task_history(agent_id, ended_at)
      WHERE ended_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_task_history_provider_ended
      ON task_history(provider, ended_at);
      CREATE INDEX IF NOT EXISTS idx_task_history_session_ended
      ON task_history(provider_instance_id, ended_at);
      CREATE INDEX IF NOT EXISTS idx_task_history_cwd
      ON task_history(cwd);
      CREATE INDEX IF NOT EXISTS idx_task_history_favorited_at
      ON task_history(favorited, favorited_at);
      CREATE INDEX IF NOT EXISTS idx_agent_events_agent_type_ts
      ON agent_events(agent_id, type, ts);
    `);
    this.backfillZeroDurationHistory();
    this.backfillMissingCompletionHistory();
    this.dedupeHistoryByTaskStart();
    this.dedupeOpenCodeEvents();
    this.backfillHistoryCwd();
  }

  upsertAgent(agent: AgentStatus): void {
    this.db.prepare(`
      INSERT INTO agents (
        id, provider, provider_instance_id, name, cwd, pid, status, task, current_tool,
        waiting_for, last_result, active_since, started_at, updated_at, finished_at, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        provider = excluded.provider,
        provider_instance_id = excluded.provider_instance_id,
        name = excluded.name,
        cwd = excluded.cwd,
        pid = excluded.pid,
        status = excluded.status,
        task = excluded.task,
        current_tool = excluded.current_tool,
        waiting_for = excluded.waiting_for,
        last_result = excluded.last_result,
        active_since = excluded.active_since,
        started_at = COALESCE(agents.started_at, excluded.started_at),
        updated_at = excluded.updated_at,
        finished_at = excluded.finished_at,
        metadata_json = excluded.metadata_json
    `).run(
      agent.id,
      agent.provider,
      agent.providerInstanceId,
      agent.name,
      agent.cwd ?? null,
      agent.pid ?? null,
      agent.status,
      agent.task ?? null,
      agent.currentTool ?? null,
      agent.waitingFor ?? null,
      agent.lastResult ?? null,
      agent.activeSince ?? null,
      agent.startedAt ?? null,
      agent.updatedAt,
      agent.finishedAt ?? null,
      JSON.stringify(agent.metadata ?? {})
    );
  }

  insertEvent(event: AgentEvent): void {
    this.db.prepare(`
      INSERT INTO agent_events (agent_id, provider, provider_instance_id, type, ts, payload_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      event.agentId,
      event.provider,
      event.providerInstanceId,
      event.type,
      event.ts,
      JSON.stringify(event.payload)
    );
  }

  upsertApproval(approval: ApprovalRequest): void {
    this.db.prepare(`
      INSERT INTO approval_requests (
        id, agent_id, provider, tool_name, summary, payload_json, status, created_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        resolved_at = excluded.resolved_at,
        payload_json = excluded.payload_json
    `).run(
      approval.id,
      approval.agentId,
      approval.provider,
      approval.toolName,
      approval.summary,
      JSON.stringify(approval.payload),
      approval.status,
      approval.createdAt,
      approval.resolvedAt ?? null
    );
  }

  insertHistory(row: Omit<TaskHistory, 'id'>): TaskHistory {
    this.db.prepare(`
      INSERT OR IGNORE INTO task_history (
        agent_id, provider, provider_instance_id, cwd, task, started_at, ended_at, duration_ms, final_status, result_summary
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.agentId,
      row.provider,
      row.providerInstanceId ?? null,
      row.cwd || null,
      row.task ?? null,
      row.startedAt ?? null,
      row.endedAt ?? null,
      row.durationMs ?? null,
      row.finalStatus,
      row.resultSummary ?? null
    );
    const existing = row.endedAt
      ? this.db.prepare(`
        SELECT * FROM task_history
        WHERE agent_id = ? AND ended_at = ?
        ORDER BY id DESC
        LIMIT 1
      `).get(row.agentId, row.endedAt) as Record<string, unknown> | undefined
      : undefined;
    if (existing) return rowToHistory(existing);
    const inserted = this.db.prepare('SELECT * FROM task_history WHERE id = last_insert_rowid()')
      .get() as Record<string, unknown>;
    return rowToHistory(inserted);
  }

  hasHistoryForCompletion(agentId: string, endedAt: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 FROM task_history
      WHERE agent_id = ? AND ended_at = ?
      LIMIT 1
    `).get(agentId, endedAt);
    return Boolean(row);
  }

  getHistoryByProviderInstance(providerInstanceId: string): TaskHistory[] {
    return this.db.prepare(`
      SELECT * FROM task_history
      WHERE provider_instance_id = ?
      ORDER BY started_at ASC
    `).all(providerInstanceId).map(rowToHistory);
  }

  updateHistory(id: number, row: Omit<TaskHistory, 'id' | 'favorited' | 'favoritedAt'>): TaskHistory {
    this.db.prepare(`
      UPDATE task_history
      SET agent_id = ?, provider = ?, provider_instance_id = ?, cwd = COALESCE(NULLIF(cwd, ''), ?), task = ?, started_at = ?,
          ended_at = ?, duration_ms = ?, final_status = ?, result_summary = ?
      WHERE id = ?
    `).run(
      row.agentId,
      row.provider,
      row.providerInstanceId ?? null,
      row.cwd || null,
      row.task ?? null,
      row.startedAt ?? null,
      row.endedAt ?? null,
      row.durationMs ?? null,
      row.finalStatus,
      row.resultSummary ?? null,
      id
    );
    return this.getHistory(id) as TaskHistory;
  }

  hasSyncedProviderHistoryTurn(provider: string, providerInstanceId: string, startedAt: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM provider_history_sync
      WHERE provider = ? AND provider_instance_id = ? AND started_at = ?
    `).get(provider, providerInstanceId, startedAt));
  }

  markProviderHistoryTurnSynced(provider: string, providerInstanceId: string, startedAt: string): void {
    this.db.prepare(`
      INSERT OR IGNORE INTO provider_history_sync (provider, provider_instance_id, started_at)
      VALUES (?, ?, ?)
    `).run(provider, providerInstanceId, startedAt);
  }

  insertEventIfMissing(event: AgentEvent): void {
    const payload = JSON.stringify(event.payload);
    const exists = this.db.prepare(`
      SELECT 1 FROM agent_events
      WHERE agent_id = ? AND provider_instance_id = ? AND type = ? AND ts = ? AND payload_json = ?
      LIMIT 1
    `).get(event.agentId, event.providerInstanceId, event.type, event.ts, payload);
    if (!exists) this.insertEvent(event);
  }

  deleteCompletionEvents(agentId: string, providerInstanceId: string, endedAt: string): void {
    this.db.prepare(`
      DELETE FROM agent_events
      WHERE agent_id = ? AND provider_instance_id = ? AND ts = ?
        AND type IN ('tool_finished', 'finished', 'error')
    `).run(agentId, providerInstanceId, endedAt);
  }

  hasHistoryForTaskStart(agentId: string, startedAt: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 FROM task_history
      WHERE agent_id = ? AND started_at = ?
      LIMIT 1
    `).get(agentId, startedAt);
    return Boolean(row);
  }

  findHistoryByTaskStart(agentId: string, startedAt: string): TaskHistory | undefined {
    const row = this.db.prepare(`
      SELECT * FROM task_history
      WHERE agent_id = ? AND started_at = ?
      ORDER BY id DESC
      LIMIT 1
    `).get(agentId, startedAt) as Record<string, unknown> | undefined;
    return row ? rowToHistory(row) : undefined;
  }

  findLatestTaskStart(agentId: string, beforeTs: string): { startedAt: string; task?: string; cwd?: string } | undefined {
    const row = this.db.prepare(`
      SELECT ts, payload_json FROM agent_events
      WHERE agent_id = ? AND type = 'started' AND ts <= ?
      ORDER BY ts DESC
      LIMIT 1
    `).get(agentId, beforeTs) as { ts: string; payload_json: string } | undefined;
    if (!row) return undefined;
    const payload = parseJsonObject(row.payload_json);
    return {
      startedAt: row.ts,
      cwd: nullableString(payload.cwd ?? payload.directory),
      task: cleanTaskText(payload.prompt ?? payload.task ?? payload.message) ?? taskFromTranscript(payload, row.ts)
    };
  }

  listAgents(): AgentStatus[] {
    return this.db.prepare('SELECT * FROM agents ORDER BY updated_at DESC').all().map(rowToAgent);
  }

  // Agent rows outlive their process, so a long-lived database accumulates entries
  // whose pid is gone. Task history is keyed separately and is left untouched.
  deleteDeadAgents(isAlive: (pid: number) => boolean): number {
    const rows = this.db.prepare('SELECT id, pid FROM agents WHERE pid IS NOT NULL').all() as Array<{ id: string; pid: number }>;
    const dead = rows.filter((row) => Number.isInteger(row.pid) && !isAlive(row.pid));
    const statement = this.db.prepare('DELETE FROM agents WHERE id = ?');
    for (const row of dead) statement.run(row.id);
    return dead.length;
  }

  listApprovals(): ApprovalRequest[] {
    return this.db.prepare(`
      SELECT * FROM approval_requests
      WHERE status = 'pending'
      ORDER BY created_at DESC
    `).all().map(rowToApproval);
  }

  expirePendingApprovals(provider: AgentStatus['provider'], resolvedAt: string): string[] {
    const rows = this.db.prepare(`
      SELECT agent_id FROM approval_requests
      WHERE provider = ? AND status = 'pending'
    `).all(provider) as Array<{ agent_id: string }>;
    this.db.prepare(`
      UPDATE approval_requests
      SET status = 'expired', resolved_at = ?
      WHERE provider = ? AND status = 'pending'
    `).run(resolvedAt, provider);
    return rows.map((row) => row.agent_id);
  }

  expireInvalidPendingApprovals(resolvedAt: string): string[] {
    const approvals = this.listApprovals().filter(isInvalidApproval);
    if (!approvals.length) return [];
    const update = this.db.prepare(`
      UPDATE approval_requests
      SET status = 'expired', resolved_at = ?
      WHERE id = ? AND status = 'pending'
    `);
    for (const approval of approvals) update.run(resolvedAt, approval.id);
    return approvals.map((approval) => approval.agentId);
  }

  listHistoryCwds(): string[] {
    return this.db.prepare(`
      SELECT cwd FROM task_history
      WHERE cwd IS NOT NULL AND cwd <> ''
      GROUP BY cwd
      ORDER BY COUNT(*) DESC, cwd ASC
    `).all().map((row) => String(row.cwd));
  }

  listHistory(search = '', provider: HistoryProviderFilter = 'all', limit = 50, offset = 0, sessionId = '', favoritesOnly = false, cwd = ''): TaskHistory[] {
    const { where, params } = historyFilter(search, provider, sessionId, favoritesOnly, cwd);
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const safeOffset = Math.max(0, Math.floor(offset));
    return this.db.prepare(`
      SELECT * FROM task_history ${where}
      ORDER BY COALESCE(ended_at, started_at) DESC
      LIMIT :limit OFFSET :offset
    `).all({ ...params, ':limit': safeLimit, ':offset': safeOffset }).map(rowToHistory);
  }

  // Full chronological record of one session for the aggregate view.
  listSessionHistory(sessionId: string): TaskHistory[] {
    const safeSessionId = sessionId.trim();
    if (!safeSessionId) return [];
    return this.db.prepare(`
      SELECT * FROM task_history
      WHERE provider_instance_id = ?
      ORDER BY COALESCE(ended_at, started_at) ASC, id ASC
      LIMIT 500
    `).all(safeSessionId).map(rowToHistory);
  }

  countHistory(search = '', provider: HistoryProviderFilter = 'all', sessionId = '', favoritesOnly = false, cwd = ''): number {
    const { where, params } = historyFilter(search, provider, sessionId, favoritesOnly, cwd);
    const row = this.db.prepare(`SELECT COUNT(*) AS count FROM task_history ${where}`).get(params);
    return Number(row?.count ?? 0);
  }

  getHistory(id: number): TaskHistory | undefined {
    const row = this.db.prepare('SELECT * FROM task_history WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? rowToHistory(row) : undefined;
  }

  setHistoryFavorite(id: number, favorited: boolean): TaskHistory | undefined {
    const history = this.getHistory(id);
    if (!history) return undefined;
    const favoritedAt = favorited ? new Date().toISOString() : null;
    this.db.prepare(`
      UPDATE task_history
      SET favorited = ?, favorited_at = ?
      WHERE id = ?
    `).run(favorited ? 1 : 0, favoritedAt, id);
    return this.getHistory(id);
  }

  deleteHistory(id: number): { deletedHistory: number; deletedEvents: number } {
    const history = this.getHistory(id);
    if (!history) return { deletedHistory: 0, deletedEvents: 0 };

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const deletedHistory = Number(this.db.prepare('DELETE FROM task_history WHERE id = ?').run(id).changes);
      const deletedEvents = history.endedAt
        ? Number(this.db.prepare(`
          DELETE FROM agent_events
          WHERE agent_id = ? AND ts = ? AND type IN ('finished', 'error')
        `).run(history.agentId, history.endedAt).changes)
        : 0;
      this.db.exec('COMMIT');
      return { deletedHistory, deletedEvents };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  deleteHistorySession(sessionId: string): { deletedHistory: number; deletedEvents: number } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const deletedHistory = Number(this.db.prepare(`
        DELETE FROM task_history WHERE provider_instance_id = ?
      `).run(sessionId).changes);
      const deletedEvents = Number(this.db.prepare(`
        DELETE FROM agent_events WHERE provider_instance_id = ?
      `).run(sessionId).changes);
      this.db.exec('COMMIT');
      return { deletedHistory, deletedEvents };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  deleteHistoryBatch(ids: number[]): { deletedHistory: number; deletedEvents: number } {
    const safeIds = [...new Set(ids)].filter((id) => Number.isInteger(id) && id >= 1);
    if (!safeIds.length) return { deletedHistory: 0, deletedEvents: 0 };
    const placeholders = safeIds.map(() => '?').join(', ');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const histories = this.db.prepare(`
        SELECT id, agent_id, ended_at FROM task_history WHERE id IN (${placeholders})
      `).all(...safeIds) as Array<{ id: number; agent_id: string; ended_at: string | null }>;
      const deletedHistory = Number(this.db.prepare(`
        DELETE FROM task_history WHERE id IN (${placeholders})
      `).run(...safeIds).changes);
      const deleteEvents = this.db.prepare(`
        DELETE FROM agent_events
        WHERE agent_id = ? AND ts = ? AND type IN ('finished', 'error')
      `);
      let deletedEvents = 0;
      for (const history of histories) {
        if (!history.ended_at) continue;
        deletedEvents += Number(deleteEvents.run(history.agent_id, history.ended_at).changes);
      }
      this.db.exec('COMMIT');
      return { deletedHistory, deletedEvents };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  listEventsForHistory(history: TaskHistory, limit = 80): AgentEvent[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const startedAt = history.startedAt ?? '';
    const endedAt = history.endedAt ?? '';
    return this.db.prepare(`
      SELECT * FROM agent_events
      WHERE agent_id = ?
        AND (? = '' OR provider_instance_id = ?)
        AND (? = '' OR ts >= ?)
        AND (? = '' OR ts <= ?)
      ORDER BY ts ASC, id ASC
      LIMIT ?
    `).all(
      history.agentId,
      history.providerInstanceId ?? '',
      history.providerInstanceId ?? '',
      startedAt,
      startedAt,
      endedAt,
      endedAt,
      safeLimit
    ).map(rowToEvent);
  }

  countTodayHistory(sinceIso: string, beforeIso: string): DashboardStats {
    const rows = this.db.prepare(`
      SELECT final_status AS status, COUNT(*) AS count
      FROM task_history
      WHERE ended_at >= ? AND ended_at < ? AND final_status IN ('finished', 'error')
      GROUP BY final_status
    `).all(sinceIso, beforeIso) as Array<{ status: string; count: number }>;
    return {
      todayFinished: rows.find((row) => row.status === 'finished')?.count ?? 0,
      todayError: rows.find((row) => row.status === 'error')?.count ?? 0
    };
  }

  // 收藏是用户主动标记要长期留着的，豁免于保留期清理
  cleanupHistory(cutoffIso: string): void {
    this.db.prepare(`
      DELETE FROM task_history
      WHERE favorited = 0 AND ended_at IS NOT NULL AND ended_at < ?
    `).run(cutoffIso);
  }

  cleanupEvents(cutoffIso: string): void {
    this.db.prepare('DELETE FROM agent_events WHERE ts < ?').run(cutoffIso);
  }

  cleanupResolvedApprovals(cutoffIso: string): void {
    this.db.prepare(`
      DELETE FROM approval_requests
      WHERE status != 'pending' AND resolved_at IS NOT NULL AND resolved_at < ?
    `).run(cutoffIso);
  }

  private addColumnIfMissing(table: string, column: string, type: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((item) => item.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }

  private backfillHistoryCwd(): void {
    // 工具可能切换到子目录，只取本轮开始、结束事件，再回退到同一会话的目录。
    this.db.exec(`
      UPDATE task_history AS h SET cwd = COALESCE(
        (SELECT COALESCE(NULLIF(json_extract(e.payload_json, '$.cwd'), ''), NULLIF(json_extract(e.payload_json, '$.directory'), ''))
         FROM agent_events e
         WHERE e.agent_id = h.agent_id AND e.provider = h.provider
           AND e.provider_instance_id = h.provider_instance_id
           AND e.type = 'started' AND e.ts = h.started_at AND json_valid(e.payload_json)
         ORDER BY e.id DESC LIMIT 1),
        (SELECT NULLIF(json_extract(e.payload_json, '$.cwd'), '')
         FROM agent_events e
         WHERE e.agent_id = h.agent_id AND e.provider = h.provider
           AND e.provider_instance_id = h.provider_instance_id
           AND e.type IN ('finished', 'error') AND e.ts = h.ended_at AND json_valid(e.payload_json)
         ORDER BY e.id DESC LIMIT 1),
        (SELECT NULLIF(a.cwd, '') FROM agents a
         WHERE a.id = h.agent_id AND a.provider = h.provider AND a.provider_instance_id = h.provider_instance_id)
      )
      WHERE h.cwd IS NULL OR h.cwd = ''
    `);
  }

  private backfillZeroDurationHistory(): void {
    const rows = this.db.prepare(`
      SELECT id, agent_id, ended_at FROM task_history
      WHERE duration_ms = 0 AND ended_at IS NOT NULL
      ORDER BY id DESC
      LIMIT 500
    `).all() as Array<{ id: number; agent_id: string; ended_at: string }>;
    const update = this.db.prepare('UPDATE task_history SET started_at = ?, duration_ms = ? WHERE id = ?');
    for (const row of rows) {
      const started = this.findLatestTaskStart(row.agent_id, row.ended_at);
      if (!started || started.startedAt === row.ended_at) continue;
      const duration = Date.parse(row.ended_at) - Date.parse(started.startedAt);
      if (Number.isFinite(duration) && duration >= 0) update.run(started.startedAt, duration, row.id);
    }
  }

  private dedupeCompletionHistory(): void {
    this.db.exec(`
      DELETE FROM task_history
      WHERE ended_at IS NOT NULL
        AND id NOT IN (
          SELECT MIN(id)
          FROM task_history
          WHERE ended_at IS NOT NULL
          GROUP BY agent_id, ended_at
        );
    `);
  }

  // Keep the earliest completion per user turn; later shutdown/end_turn echoes are dropped.
  // NULL started_at rows are left alone — SQLite GROUP BY treats NULLs as equal, which
  // would collapse every legacy row without a start into one.
  private dedupeHistoryByTaskStart(): void {
    this.db.exec(`
      DELETE FROM task_history
      WHERE started_at IS NOT NULL
        AND id NOT IN (
          SELECT MIN(id)
          FROM task_history
          WHERE started_at IS NOT NULL
          GROUP BY agent_id, started_at
        );
    `);
  }

  private dedupeOpenCodeEvents(): void {
    this.db.exec(`
      DELETE FROM agent_events
      WHERE provider = 'opencode'
        AND id NOT IN (
          SELECT MIN(id)
          FROM agent_events
          WHERE provider = 'opencode'
          GROUP BY agent_id, provider_instance_id, type, ts, payload_json
        );
    `);
  }

  private backfillMissingCompletionHistory(): void {
    const rows = this.db.prepare(`
      SELECT e.id, e.agent_id, e.provider, e.provider_instance_id, e.type, e.ts, e.payload_json
      FROM agent_events e
      WHERE e.type IN ('finished', 'error')
        AND NOT EXISTS (
          SELECT 1 FROM task_history h
          WHERE h.agent_id = e.agent_id AND h.ended_at = e.ts
        )
      ORDER BY e.id DESC
      LIMIT 500
    `).all() as Array<{
      id: number;
      agent_id: string;
      provider: TaskHistory['provider'];
      provider_instance_id: string | null;
      type: 'finished' | 'error';
      ts: string;
      payload_json: string;
    }>;

    for (const row of rows.reverse()) {
      const payload = parseJsonObject(row.payload_json);
      const started = this.findLatestTaskStart(row.agent_id, row.ts);
      if (!started) continue;
      // One user turn -> one history row (skip end_turn+shutdown echoes).
      if (this.hasHistoryForTaskStart(row.agent_id, started.startedAt)) continue;
      // Orphan shutdown after the turn already completed has no open task to recover.
      if (String(payload.reason ?? '') === 'shutdown') continue;
      const resultSummary = nullableString(
        payload.last_assistant_message ?? payload.result ?? payload.error ?? payload.message
      );
      const task = cleanTaskText(payload.prompt ?? payload.task ?? payload.message) ??
        taskFromTranscript(payload, row.ts) ??
        started.task;
      if (!task && !resultSummary) continue;
      this.insertHistory({
        agentId: row.agent_id,
        provider: row.provider,
        providerInstanceId: nullableString(row.provider_instance_id),
        cwd: started.cwd || nullableString(payload.cwd),
        task,
        startedAt: started.startedAt,
        endedAt: row.ts,
        durationMs: completionDurationMs(started.startedAt, row.ts),
        finalStatus: row.type === 'finished' ? 'finished' : 'error',
        resultSummary
      });
    }
  }
}

function rowToAgent(row: Record<string, unknown>): AgentStatus {
  return {
    id: String(row.id),
    provider: row.provider as AgentStatus['provider'],
    providerInstanceId: String(row.provider_instance_id),
    name: String(row.name),
    cwd: nullableString(row.cwd),
    pid: nullableNumber(row.pid),
    status: row.status as AgentStatus['status'],
    task: nullableString(row.task),
    currentTool: nullableString(row.current_tool),
    waitingFor: nullableString(row.waiting_for),
    lastResult: nullableString(row.last_result),
    activeSince: nullableString(row.active_since),
    startedAt: nullableTimestamp(row.started_at),
    updatedAt: String(row.updated_at),
    finishedAt: nullableString(row.finished_at),
    metadata: parseJsonObject(row.metadata_json)
  };
}

function rowToApproval(row: Record<string, unknown>): ApprovalRequest {
  return {
    id: String(row.id),
    agentId: String(row.agent_id),
    provider: row.provider as ApprovalRequest['provider'],
    toolName: String(row.tool_name),
    summary: String(row.summary),
    payload: parseJson(row.payload_json),
    status: row.status as ApprovalRequest['status'],
    createdAt: String(row.created_at),
    resolvedAt: nullableString(row.resolved_at)
  };
}

function rowToHistory(row: Record<string, unknown>): TaskHistory {
  return {
    id: Number(row.id),
    agentId: String(row.agent_id),
    provider: row.provider as TaskHistory['provider'],
    providerInstanceId: nullableString(row.provider_instance_id),
    cwd: nullableString(row.cwd),
    task: nullableString(row.task),
    startedAt: nullableTimestamp(row.started_at),
    endedAt: nullableString(row.ended_at),
    durationMs: nullableNumber(row.duration_ms),
    finalStatus: row.final_status as TaskHistory['finalStatus'],
    resultSummary: nullableString(row.result_summary),
    favorited: Number(row.favorited ?? 0) === 1,
    favoritedAt: nullableString(row.favorited_at)
  };
}

function rowToEvent(row: Record<string, unknown>): AgentEvent {
  return {
    id: Number(row.id),
    agentId: String(row.agent_id),
    provider: row.provider as AgentEvent['provider'],
    providerInstanceId: String(row.provider_instance_id),
    type: row.type as AgentEvent['type'],
    ts: String(row.ts),
    payload: compactEventPayload(parseJsonObject(row.payload_json))
  };
}

function compactEventPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const input = parseJsonObject(payload.tool_input ?? payload.toolInput);
  return {
    hookEventName: nullableString(payload.hook_event_name ?? payload.hookEventName),
    toolName: nullableString(payload.tool_name ?? payload.toolName ?? payload.name),
    command: nullableString(input.command),
    filePath: nullableString(input.file_path ?? input.filePath ?? input.path),
    cwd: nullableString(payload.cwd ?? payload.directory),
    message: truncate(nullableString(payload.message), 240),
    error: truncate(nullableString(payload.error), 240),
    result: truncate(nullableString(payload.result ?? payload.last_assistant_message ?? payload.lastAssistantMessage), 1200)
  };
}

function truncate(value: string | undefined, max: number): string | undefined {
  return value && value.length > max ? `${value.slice(0, max)}...` : value;
}

function isInvalidApproval(approval: ApprovalRequest): boolean {
  const payload = approval.payload as Record<string, unknown>;
  return approval.toolName === 'unknown' && !payload.tool_input && !payload.toolInput;
}

function parseJson(value: unknown): unknown {
  try {
    return JSON.parse(String(value ?? '{}'));
  } catch {
    return {};
  }
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  const parsed = parseJson(value);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}

function historyFilter(search: string, provider: HistoryProviderFilter, sessionId: string, favoritesOnly: boolean, cwd: string) {
  const where = `WHERE (:provider = 'all' OR provider = :provider)
    AND (:sessionId = '' OR provider_instance_id = :sessionId)
    AND (:favoritesOnly = 0 OR favorited = 1)
    ${cwd ? 'AND cwd = :cwd' : ''}
    AND (:search = '%%' OR task LIKE :search OR provider LIKE :search OR provider_instance_id LIKE :search
      OR agent_id LIKE :search OR final_status LIKE :search OR result_summary LIKE :search OR cwd LIKE :search)`;
  const params: Record<string, string | number> = {
    ':provider': historyProviderFilter(provider),
    ':sessionId': sessionId,
    ':favoritesOnly': favoritesOnly ? 1 : 0,
    ':search': `%${search}%`
  };
  if (cwd) params[':cwd'] = cwd;
  return { where, params };
}

function historyProviderFilter(value: unknown): HistoryProviderFilter {
  return value === 'claude' || value === 'codex' || value === 'grok' || value === 'opencode' || value === 'antigravity' ? value : 'all';
}

function nullableString(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

// Rows written before epoch-millisecond startedAt values were normalized may
// hold strings like "1784251951779.0"; convert those to ISO on read.
function nullableTimestamp(value: unknown): string | undefined {
  const raw = nullableString(value);
  if (!raw || !/^\d+(\.\d+)?$/.test(raw)) return raw;
  const ms = Number(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function nullableNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function completionDurationMs(startedAt: string, endedAt: string): number | undefined {
  const duration = Date.parse(endedAt) - Date.parse(startedAt);
  return Number.isFinite(duration) && duration >= 0 ? duration : undefined;
}

function taskFromTranscript(payload: Record<string, unknown>, beforeTs?: string): string | undefined {
  const transcriptPath = String(payload.transcript_path ?? payload.transcriptPath ?? '').trim();
  if (!transcriptPath) return undefined;
  const cutoff = beforeTs ? Date.parse(beforeTs) : undefined;
  const hasCutoff = typeof cutoff === 'number' && Number.isFinite(cutoff);
  try {
    const lines = readFileSync(transcriptPath, 'utf8').trim().split(/\r?\n/).reverse();
    for (const line of lines) {
      const row = JSON.parse(line) as Record<string, unknown>;
      const rowTs = Date.parse(String(row.timestamp ?? ''));
      if (hasCutoff && Number.isFinite(rowTs) && rowTs > cutoff) continue;
      if (row.type !== 'user' || row.promptSource !== 'typed') continue;
      const text = userMessageText(row.message);
      if (text) return text;
    }
  } catch {
    return undefined;
  }
}

function userMessageText(message: unknown): string | undefined {
  const row = message as Record<string, unknown> | undefined;
  if (!row || row.role !== 'user') return undefined;
  if (typeof row.content === 'string') return row.content.trim() || undefined;
  if (!Array.isArray(row.content)) return undefined;
  return row.content
    .map((item) => typeof item === 'string'
      ? item
      : typeof item === 'object' && item !== null && (item as Record<string, unknown>).type === 'text'
        ? String((item as Record<string, unknown>).text ?? '')
        : '')
    .join('')
    .trim() || undefined;
}
