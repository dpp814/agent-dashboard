import type { AgentStatus } from '@agent-monitor/shared';
import { serverConfig } from '../config.js';
import { AppDatabase } from '../db/Database.js';
import { AntigravityProvider } from '../providers/antigravity/AntigravityProvider.js';
import { ClaudeProvider } from '../providers/claude/ClaudeProvider.js';
import { CodexProvider } from '../providers/codex/CodexProvider.js';
import { GrokProvider } from '../providers/grok/GrokProvider.js';
import { OpenCodeProvider } from '../providers/opencode/OpenCodeProvider.js';
import { syncOpenCodeHistory } from '../providers/opencode/syncHistory.js';
import { StateStore } from './StateStore.js';
import { WebSocketHub } from '../ws/WebSocketHub.js';

export class DiscoveryService {
  private timer: NodeJS.Timeout | undefined;
  private cleanupTimer: NodeJS.Timeout | undefined;
  private providers = [new ClaudeProvider(), new CodexProvider(), new GrokProvider(), new OpenCodeProvider(), new AntigravityProvider()];
  private readonly startedAt = new Date().toISOString();

  constructor(
    private store: StateStore,
    private db: AppDatabase,
    private ws: WebSocketHub
  ) {}

  start(): void {
    void this.poll();
    this.timer = setInterval(() => void this.poll(), serverConfig.pollMs);
    this.cleanupOldRows();
    this.cleanupTimer = setInterval(() => this.cleanupOldRows(), 60 * 60 * 1000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
  }

  private async poll(): Promise<void> {
    for (const provider of this.providers) {
      try {
        const agents = await provider.discover();
        const seenIds = new Set<string>();
        let changedAny = false;
        for (const agent of agents as AgentStatus[]) {
          seenIds.add(agent.id);
          const { changed } = this.store.upsertDiscovered(agent);
          if (changed) changedAny = true;
        }
        if (this.store.markProviderMissing(provider.type, seenIds).length) changedAny = true;
        const history = provider instanceof OpenCodeProvider ? syncOpenCodeHistory(provider, this.db).upserted
          : provider instanceof AntigravityProvider ? provider.syncHistory(this.db) : [];
        let refreshHistory = false;
        for (const row of history) {
          if (row.provider === 'antigravity' && row.endedAt && row.endedAt < this.startedAt) {
            refreshHistory = true;
            continue;
          }
          this.ws.broadcast({ type: 'history', payload: row });
        }
        if (changedAny || history.length) {
          this.ws.broadcast({ type: 'snapshot', payload: this.store.snapshot(), refreshHistory });
        }
      } catch (error) {
        this.ws.broadcast({
          type: 'error',
          payload: { message: `${provider.type} discovery failed: ${error instanceof Error ? error.message : String(error)}` }
        });
      }
    }
  }

  private cleanupOldRows(): void {
    // historyDays <= 0 表示永久保留历史，不做清理
    if (serverConfig.historyDays <= 0) return;
    const cutoff = new Date(Date.now() - serverConfig.historyDays * 24 * 60 * 60 * 1000).toISOString();
    this.db.cleanupHistory(cutoff);
    this.db.cleanupEvents(cutoff);
    this.db.cleanupResolvedApprovals(cutoff);
  }
}
