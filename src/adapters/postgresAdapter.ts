import pg from 'pg';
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

const { Pool } = pg;

export interface PostgresAdapterOptions {
  connectionString: string;
  statementTimeoutMs?: number;
}

const DEFAULT_STATEMENT_TIMEOUT_MS = 10_000;

export class PostgresAdapter implements DatabaseAdapter {
  readonly dialect = 'postgres' as const;
  private readonly connectionString: string;
  private readonly statementTimeoutMs: number;
  private pool: pg.Pool | null = null;

  constructor(options: PostgresAdapterOptions) {
    if (!options.connectionString) {
      throw new Error('PostgresAdapter requires a connectionString.');
    }
    this.connectionString = options.connectionString;
    this.statementTimeoutMs =
      options.statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
  }

  private getPool(): pg.Pool {
    if (!this.pool) {
      throw new Error('PostgreSQL pool is not connected. Call connect() first.');
    }
    return this.pool;
  }

  async connect(): Promise<void> {
    if (this.pool) return;

    const pool = new Pool({
      connectionString: this.connectionString,
      max: 4,
      connectionTimeoutMillis: this.statementTimeoutMs,
      statement_timeout: this.statementTimeoutMs,
    });

    pool.on('connect', (client) => {
      void client
        .query(
          `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY; SET statement_timeout = ${Math.floor(this.statementTimeoutMs)}`,
        )
        .catch(() => {});
    });

    try {
      const client = await pool.connect();
      try {
        await client.query(
          `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY; SET statement_timeout = ${Math.floor(this.statementTimeoutMs)}`,
        );
        await client.query('SELECT 1');
      } finally {
        client.release();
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
    const res = await pool.query<{
      name: string;
      type: string;
      schema_name: string;
    }>(
      `SELECT table_name AS name, table_type AS type, table_schema AS schema_name
       FROM information_schema.tables
       WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
       ORDER BY table_schema, table_name`,
    );

    return res.rows.map((r) => ({
      name: r.name,
      type: r.type.toLowerCase().includes('view') ? 'view' : 'table',
      schema: r.schema_name,
    }));
  }

  async describeTable(tableName: string): Promise<ColumnInfo[]> {
    const tables = await this.listTables();
    const [maybeSchema, maybeName] = tableName.includes('.')
      ? tableName.split('.', 2)
      : [undefined, tableName];

    const matched = tables.find((t) =>
      maybeSchema
        ? t.schema === maybeSchema && t.name === maybeName
        : t.name === tableName,
    );

    if (!matched) {
      throw new Error(`Table or view '${tableName}' does not exist.`);
    }

    const schema = matched.schema ?? 'public';
    const name = matched.name;
    const pool = this.getPool();

    const colsRes = await pool.query<{
      name: string;
      type: string;
      is_nullable: string;
      default_value: string | null;
      is_pk: boolean;
    }>(
      `SELECT
         c.column_name AS name,
         c.data_type AS type,
         c.is_nullable AS is_nullable,
         c.column_default AS default_value,
         EXISTS (
           SELECT 1
           FROM information_schema.table_constraints tc
           JOIN information_schema.key_column_usage kcu
             ON tc.constraint_name = kcu.constraint_name
            AND tc.table_schema = kcu.table_schema
           WHERE tc.constraint_type = 'PRIMARY KEY'
             AND tc.table_schema = c.table_schema
             AND tc.table_name = c.table_name
             AND kcu.column_name = c.column_name
         ) AS is_pk
       FROM information_schema.columns c
       WHERE c.table_schema = $1 AND c.table_name = $2
       ORDER BY c.ordinal_position`,
      [schema, name],
    );

    return colsRes.rows.map((r) => ({
      name: r.name,
      type: r.type,
      nullable: r.is_nullable.toUpperCase() === 'YES',
      primaryKey: Boolean(r.is_pk),
      defaultValue: r.default_value,
    }));
  }

  async query(sql: string, maxRows?: number): Promise<QueryResult> {
    const pool = this.getPool();
    const { statementType } = assertReadOnlySql(sql);
    const capped = clampMaxRows(maxRows);
    const executableSql = enforceRowLimit(sql, capped);

    const res = await pool.query<Record<string, unknown>>(executableSql);
    const allRows = res.rows ?? [];
    const slicedRows = allRows.slice(0, capped);
    const columns =
      res.fields && res.fields.length > 0
        ? res.fields.map((f) => f.name)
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
