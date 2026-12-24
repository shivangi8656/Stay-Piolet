import fs from 'node:fs';
import path from 'node:path';
import type { DecisionSource, ExecutionLogEntry } from '../shared/types.ts';

export class ExecutionLogger {
  private readonly entries: ExecutionLogEntry[] = [];
  private readonly maxMemoryEntries = 600;
  private readonly filePath: string | null;
  private seq = 0;

  constructor(opts?: { logDir?: string; runLabel?: string; persistToDisk?: boolean }) {
    const persist = opts?.persistToDisk ?? true;
    if (!persist) {
      this.filePath = null;
      return;
    }

    try {
      const safeDir = path.resolve(process.cwd(), opts?.logDir || 'logs');
      fs.mkdirSync(safeDir, { recursive: true });
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const label = (opts?.runLabel || 'staypilot').replace(/[^a-zA-Z0-9_-]/g, '');
      this.filePath = path.join(safeDir, `${label}-${ts}.jsonl`);
    } catch {
      this.filePath = null;
    }
  }

  log(entry: {
    hotelTime: string;
    category: ExecutionLogEntry['category'];
    action: string;
    source: DecisionSource | 'system';
    status: ExecutionLogEntry['status'];
    reason: string;
    payloadSummary?: string;
    latencyMs?: number;
    endpoint?: string;
  }): ExecutionLogEntry {
    this.seq += 1;
    const record: ExecutionLogEntry = {
      logId: `log-${this.seq}`,
      wallTime: new Date().toISOString(),
      ...entry,
    };

    this.entries.unshift(record);
    if (this.entries.length > this.maxMemoryEntries) {
      this.entries.length = this.maxMemoryEntries;
    }

    if (this.filePath) {
      fs.appendFile(this.filePath, `${JSON.stringify(record)}\n`, () => {
        // Non-blocking audit log write
      });
    }

    return record;
  }

  getRecent(limit = 150): ExecutionLogEntry[] {
    return this.entries.slice(0, limit);
  }

  getAll(): ExecutionLogEntry[] {
    return [...this.entries];
  }

  getLogFilePath(): string | null {
    return this.filePath;
  }
}
