import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type AuditStatus = 'success' | 'blocked' | 'error';

export interface AuditEntry {
  timestamp: string;
  tool: string;
  dialect: string;
  status: AuditStatus;
  rowCount?: number;
  durationMs: number;
  sqlPreview?: string;
  blockedReason?: string;
}

export type AuditEntryInput = Omit<AuditEntry, 'timestamp'> & {
  timestamp?: string;
};

export interface AuditLoggerOptions {
  filePath?: string;
  maxBufferSize?: number;
}

const DEFAULT_BUFFER_SIZE = 500;
const MAX_SQL_PREVIEW_LENGTH = 200;

export function formatSqlPreview(sql?: string): string | undefined {
  if (!sql) return undefined;
  const compact = sql.replace(/\s+/g, ' ').trim();
  if (compact.length <= MAX_SQL_PREVIEW_LENGTH) {
    return compact;
  }
  return `${compact.slice(0, MAX_SQL_PREVIEW_LENGTH - 3)}...`;
}

export class AuditLogger {
  private readonly filePath?: string;
  private readonly maxBufferSize: number;
  private readonly buffer: AuditEntry[] = [];
  private dirEnsured = false;

  constructor(options: AuditLoggerOptions = {}) {
    this.filePath = options.filePath;
    this.maxBufferSize = Math.max(1, options.maxBufferSize ?? DEFAULT_BUFFER_SIZE);
  }

  log(input: AuditEntryInput): AuditEntry {
    const entry: AuditEntry = {
      timestamp: input.timestamp ?? new Date().toISOString(),
      tool: input.tool,
      dialect: input.dialect,
      status: input.status,
      durationMs: Math.max(0, Math.round(input.durationMs)),
      ...(input.rowCount !== undefined ? { rowCount: input.rowCount } : {}),
      ...(input.sqlPreview !== undefined
        ? { sqlPreview: formatSqlPreview(input.sqlPreview) }
        : {}),
      ...(input.blockedReason !== undefined
        ? { blockedReason: input.blockedReason }
        : {}),
    };

    if (this.buffer.length >= this.maxBufferSize) {
      this.buffer.shift();
    }
    this.buffer.push(entry);

    if (this.filePath) {
      try {
        if (!this.dirEnsured) {
          mkdirSync(dirname(this.filePath), { recursive: true });
          this.dirEnsured = true;
        }
        appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8');
      } catch (err) {
        // Write audit sink failures to stderr so stdio MCP protocol stream stays clean
        console.error(
          `[db-readonly-mcp] Failed to write audit log to ${this.filePath}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    return entry;
  }

  getEntries(): AuditEntry[] {
    return [...this.buffer];
  }

  getRecent(limit = 50): AuditEntry[] {
    if (limit <= 0) return [];
    return this.buffer.slice(-limit);
  }

  clear(): void {
    this.buffer.length = 0;
  }
}
