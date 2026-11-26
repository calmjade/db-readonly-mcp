import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import {
  assertReadOnlySql,
  clampMaxRows,
  enforceRowLimit,
} from '../guard/sqlGuard.js';
import type {
  ColumnInfo,
  DatabaseAdapter,
  QueryResult,
  TableInfo,
} from './types.js';

export interface MysqlAdapterOptions {
  uri: string;
  queryTimeoutMs?: number;
}

const DEFAULT_QUERY_TIMEOUT_MS = 10_000;

export class MysqlAdapter implements DatabaseAdapter {
  readonly dialect = 'mysql' as const;
  private readonly uri: string;
  private readonly queryTimeoutMs: number;
  private pool: Pool | null = null;

  constructor(options: MysqlAdapterOptions) {
    if (!options.uri) {
      throw new Error('MysqlAdapter requires a connection URI.');
    }
    this.uri = options.uri;
    this.queryTimeoutMs = options.queryTimeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
  }

  private getPool(): Pool {
    if (!this.pool) {
      throw new Error('MySQL pool is not connected. Call connect() first.');
    }
    return this.pool;
  }

  async connect(): Promise<void> {
    if (this.pool) return;

    const pool = mysql.createPool({
      uri: this.uri,
      waitForConnections: true,
      connectionLimit: 4,
      connectTimeout: this.queryTimeoutMs,
    });

    pool.on('connection', (conn) => {
      void conn.query('SET SESSION TRANSACTION READ ONLY').catch(() => {});
    });

    try {
      const conn = await pool.getConnection();
      try {
        await conn.query('SET SESSION TRANSACTION READ ONLY');
        await conn.query('SELECT 1');
      } finally {
        conn.release();
      }
      this.pool = pool;
    } catch (err) {
      await pool.end().catch(() => {});
      throw err;
    }
  }

  async close(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }

  async listTables(): Promise<TableInfo[]> {
    const pool = this.getPool();
    const [rows] = await pool.query<RowDataPacket[]>({
      sql: `SELECT TABLE_NAME AS name, TABLE_TYPE AS type, TABLE_SCHEMA AS schemaName, TABLE_ROWS AS rowCount
            FROM INFORMATION_SCHEMA.TABLES
            WHERE TABLE_SCHEMA = DATABASE()
            ORDER BY TABLE_NAME`,
      timeout: this.queryTimeoutMs,
    });

    return rows.map((r) => ({
      name: String(r['name']),
      type: String(r['type']).toLowerCase().includes('view') ? 'view' : 'table',
      schema: r['schemaName'] ? String(r['schemaName']) : undefined,
      rowCount:
        r['rowCount'] !== null && r['rowCount'] !== undefined
          ? Number(r['rowCount'])
          : undefined,
    }));
  }

  async describeTable(tableName: string): Promise<ColumnInfo[]> {
    const tables = await this.listTables();
    const exists = tables.some((t) => t.name === tableName);
    if (!exists) {
      throw new Error(`Table or view '${tableName}' does not exist.`);
    }

    const pool = this.getPool();
    const [rows] = await pool.query<RowDataPacket[]>(
      {
        sql: `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS isNullable,
                     COLUMN_KEY AS columnKey, COLUMN_DEFAULT AS defaultValue
              FROM INFORMATION_SCHEMA.COLUMNS
              WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
              ORDER BY ORDINAL_POSITION`,
        timeout: this.queryTimeoutMs,
      },
      [tableName],
    );

    return rows.map((r) => ({
      name: String(r['name']),
      type: String(r['type']),
      nullable: String(r['isNullable']).toUpperCase() === 'YES',
      primaryKey: String(r['columnKey']).toUpperCase() === 'PRI',
      defaultValue:
        r['defaultValue'] === null || r['defaultValue'] === undefined
          ? null
          : String(r['defaultValue']),
    }));
  }

  async query(sql: string, maxRows?: number): Promise<QueryResult> {
    const pool = this.getPool();
    const { statementType } = assertReadOnlySql(sql);
    const capped = clampMaxRows(maxRows);
    const executableSql = enforceRowLimit(sql, capped);

    const [rawRows, fields] = await pool.query<RowDataPacket[]>({
      sql: executableSql,
      timeout: this.queryTimeoutMs,
    });

    const allRows = Array.isArray(rawRows) ? rawRows : [];
    const slicedRows = allRows.slice(0, capped);
    const columns =
      Array.isArray(fields) && fields.length > 0
        ? fields.map((f) => f.name)
        : slicedRows[0]
          ? Object.keys(slicedRows[0])
          : [];

    const truncated =
      allRows.length > capped ||
      ((statementType === 'SELECT' || statementType === 'WITH') &&
        slicedRows.length === capped);

    return {
      columns,
      rows: slicedRows,
      rowCount: slicedRows.length,
      truncated,
    };
  }
}
