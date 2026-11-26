import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { DatabaseAdapter, DatabaseDialect } from './adapters/types.js';
import { AuditLogger } from './audit/auditLogger.js';
import {
  clampMaxRows,
  DEFAULT_MAX_ROWS,
  HARD_MAX_ROWS,
  SqlGuardError,
} from './guard/sqlGuard.js';

export interface CreateServerOptions {
  adapter: DatabaseAdapter;
  auditLogger?: AuditLogger;
  defaultMaxRows?: number;
  name?: string;
  version?: string;
}

const READONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

function quoteTableIdentifier(tableName: string, dialect: DatabaseDialect): string {
  if (dialect === 'mysql') {
    return `\`${tableName.replace(/`/g, '``')}\``;
  }
  if (dialect === 'postgres' && tableName.includes('.')) {
    return tableName
      .split('.')
      .map((part) => `"${part.replace(/"/g, '""')}"`)
      .join('.');
  }
  return `"${tableName.replace(/"/g, '""')}"`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createDbMcpServer(options: CreateServerOptions): McpServer {
  const {
    adapter,
    auditLogger = new AuditLogger(),
    defaultMaxRows = DEFAULT_MAX_ROWS,
    name = 'db-readonly-mcp',
    version = '1.0.0',
  } = options;

  const effectiveDefaultMaxRows = clampMaxRows(defaultMaxRows);
  const server = new McpServer({ name, version });

  server.registerTool(
    'list_tables',
    {
      title: 'List Database Tables',
      description:
        'List all tables and views in the connected read-only database along with optional row counts.',
      annotations: READONLY_TOOL_ANNOTATIONS,
    },
    async () => {
      const start = Date.now();
      try {
        const tables = await adapter.listTables();
        auditLogger.log({
          tool: 'list_tables',
          dialect: adapter.dialect,
          status: 'success',
          rowCount: tables.length,
          durationMs: Date.now() - start,
        });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  dialect: adapter.dialect,
                  tableCount: tables.length,
                  tables,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        const msg = errorMessage(err);
        auditLogger.log({
          tool: 'list_tables',
          dialect: adapter.dialect,
          status: 'error',
          durationMs: Date.now() - start,
          blockedReason: msg,
        });
        return {
          isError: true,
          content: [{ type: 'text', text: `Failed to list tables: ${msg}` }],
        };
      }
    },
  );

  server.registerTool(
    'describe_table',
    {
      title: 'Describe Table Schema',
      description:
        'Inspect column names, data types, nullability, primary keys, and defaults for a table or view.',
      inputSchema: {
        tableName: z
          .string()
          .min(1)
          .describe('Exact name of the table or view to inspect.'),
      },
      annotations: READONLY_TOOL_ANNOTATIONS,
    },
    async ({ tableName }) => {
      const start = Date.now();
      try {
        const columns = await adapter.describeTable(tableName);
        auditLogger.log({
          tool: 'describe_table',
          dialect: adapter.dialect,
          status: 'success',
          rowCount: columns.length,
          durationMs: Date.now() - start,
          sqlPreview: `DESCRIBE ${tableName}`,
        });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  dialect: adapter.dialect,
                  tableName,
                  columnCount: columns.length,
                  columns,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        const msg = errorMessage(err);
        auditLogger.log({
          tool: 'describe_table',
          dialect: adapter.dialect,
          status: 'error',
          durationMs: Date.now() - start,
          sqlPreview: `DESCRIBE ${tableName}`,
          blockedReason: msg,
        });
        return {
          isError: true,
          content: [
            { type: 'text', text: `Failed to describe table '${tableName}': ${msg}` },
          ],
        };
      }
    },
  );

  server.registerTool(
    'query_readonly',
    {
      title: 'Execute Read-Only SQL Query',
      description:
        'Execute a single validated read-only SQL query (SELECT, WITH, EXPLAIN, SHOW, or DESCRIBE). Writes, DDL, multi-statements, and file/system functions are blocked.',
      inputSchema: {
        sql: z
          .string()
          .min(1)
          .describe(
            'Single read-only SQL statement (SELECT, WITH, EXPLAIN, SHOW, or DESCRIBE).',
          ),
        maxRows: z
          .number()
          .int()
          .min(1)
          .max(HARD_MAX_ROWS)
          .optional()
          .describe(
            `Optional maximum rows to return (default ${effectiveDefaultMaxRows}, hard cap ${HARD_MAX_ROWS}).`,
          ),
      },
      annotations: READONLY_TOOL_ANNOTATIONS,
    },
    async ({ sql, maxRows }) => {
      const start = Date.now();
      const targetMaxRows = clampMaxRows(maxRows ?? effectiveDefaultMaxRows);
      try {
        const result = await adapter.query(sql, targetMaxRows);
        auditLogger.log({
          tool: 'query_readonly',
          dialect: adapter.dialect,
          status: 'success',
          rowCount: result.rowCount,
          durationMs: Date.now() - start,
          sqlPreview: sql,
        });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  dialect: adapter.dialect,
                  columns: result.columns,
                  rowCount: result.rowCount,
                  truncated: result.truncated,
                  rows: result.rows,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        const msg = errorMessage(err);
        const isBlocked = err instanceof SqlGuardError;
        auditLogger.log({
          tool: 'query_readonly',
          dialect: adapter.dialect,
          status: isBlocked ? 'blocked' : 'error',
          durationMs: Date.now() - start,
          sqlPreview: sql,
          blockedReason: msg,
        });
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: isBlocked
                ? `SQL query blocked by read-only guard: ${msg}`
                : `SQL execution error: ${msg}`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    'sample_rows',
    {
      title: 'Sample Table Rows',
      description:
        'Retrieve a small sample of rows from an existing table or view safely.',
      inputSchema: {
        tableName: z
          .string()
          .min(1)
          .describe('Exact name of the table or view to sample.'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Number of rows to return (default 10, max 100).'),
      },
      annotations: READONLY_TOOL_ANNOTATIONS,
    },
    async ({ tableName, limit }) => {
      const start = Date.now();
      const sampleLimit = Math.min(100, Math.max(1, Math.floor(limit ?? 10)));

      try {
        const tables = await adapter.listTables();
        const matched = tables.find((t) => {
          if (t.name === tableName) return true;
          if (t.schema && `${t.schema}.${t.name}` === tableName) return true;
          return false;
        });

        if (!matched) {
          throw new Error(`Table or view '${tableName}' does not exist.`);
        }

        const qualifiedName =
          adapter.dialect === 'postgres' && matched.schema
            ? `${matched.schema}.${matched.name}`
            : matched.name;
        const sql = `SELECT * FROM ${quoteTableIdentifier(qualifiedName, adapter.dialect)} LIMIT ${sampleLimit}`;
        const result = await adapter.query(sql, sampleLimit);

        auditLogger.log({
          tool: 'sample_rows',
          dialect: adapter.dialect,
          status: 'success',
          rowCount: result.rowCount,
          durationMs: Date.now() - start,
          sqlPreview: sql,
        });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  dialect: adapter.dialect,
                  tableName,
                  columns: result.columns,
                  rowCount: result.rowCount,
                  truncated: result.truncated,
                  rows: result.rows,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        const msg = errorMessage(err);
        auditLogger.log({
          tool: 'sample_rows',
          dialect: adapter.dialect,
          status: 'error',
          durationMs: Date.now() - start,
          sqlPreview: `SAMPLE ${tableName} LIMIT ${sampleLimit}`,
          blockedReason: msg,
        });
        return {
          isError: true,
          content: [
            { type: 'text', text: `Failed to sample table '${tableName}': ${msg}` },
          ],
        };
      }
    },
  );

  return server;
}
