import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AuditLogger, formatSqlPreview } from '../src/audit/auditLogger.js';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('AuditLogger', () => {
  it('buffers structured entries in a bounded ring buffer', () => {
    const logger = new AuditLogger({ maxBufferSize: 3 });

    logger.log({
      tool: 'list_tables',
      dialect: 'sqlite',
      status: 'success',
      rowCount: 4,
      durationMs: 2,
    });
    logger.log({
      tool: 'query_readonly',
      dialect: 'sqlite',
      status: 'blocked',
      durationMs: 1,
      sqlPreview: 'DROP TABLE orders',
      blockedReason: 'Blocked DML/DDL keyword',
    });
    logger.log({
      tool: 'query_readonly',
      dialect: 'sqlite',
      status: 'success',
      rowCount: 10,
      durationMs: 4,
      sqlPreview: 'SELECT   *   FROM   orders',
    });
    logger.log({
      tool: 'sample_rows',
      dialect: 'sqlite',
      status: 'success',
      rowCount: 5,
      durationMs: 3,
      sqlPreview: 'SELECT * FROM customers LIMIT 5',
    });

    const entries = logger.getEntries();
    expect(entries).toHaveLength(3);
    expect(entries[0]?.status).toBe('blocked');
    expect(entries[1]?.sqlPreview).toBe('SELECT * FROM orders');
    expect(entries[2]?.tool).toBe('sample_rows');
    expect(logger.getRecent(1)[0]?.tool).toBe('sample_rows');

    logger.clear();
    expect(logger.getEntries()).toHaveLength(0);
  });

  it('writes JSONL records to disk when filePath is configured', () => {
    const dir = mkdtempSync(join(tmpdir(), 'db-readonly-mcp-audit-'));
    tempDirs.push(dir);
    const logPath = join(dir, 'nested', 'audit.jsonl');

    const logger = new AuditLogger({ filePath: logPath });
    logger.log({
      tool: 'query_readonly',
      dialect: 'postgres',
      status: 'success',
      rowCount: 12,
      durationMs: 15,
      sqlPreview: 'SELECT * FROM orders LIMIT 12',
    });
    logger.log({
      tool: 'query_readonly',
      dialect: 'postgres',
      status: 'blocked',
      durationMs: 0,
      sqlPreview: "SELECT pg_read_file('/etc/passwd')",
      blockedReason: 'Blocked dangerous file/system function',
    });

    const lines = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(lines).toHaveLength(2);
    expect(lines[0]?.['dialect']).toBe('postgres');
    expect(lines[0]?.['status']).toBe('success');
    expect(lines[1]?.['status']).toBe('blocked');
    expect(lines[1]?.['blockedReason']).toContain('file/system function');
  });

  it('truncates long SQL previews cleanly', () => {
    const longSql = `SELECT ${'col, '.repeat(60)}1 FROM orders`;
    const preview = formatSqlPreview(longSql);
    expect(preview).toBeDefined();
    expect(preview!.length).toBeLessThanOrEqual(200);
    expect(preview!.endsWith('...')).toBe(true);
  });
});
