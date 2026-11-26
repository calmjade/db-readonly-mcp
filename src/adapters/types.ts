export type DatabaseDialect = 'sqlite' | 'mysql' | 'postgres';

export interface TableInfo {
  name: string;
  type: 'table' | 'view' | string;
  schema?: string;
  rowCount?: number;
}

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  primaryKey: boolean;
  defaultValue: string | null;
}

export interface QueryResult {
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  truncated: boolean;
}

export interface DatabaseAdapter {
  readonly dialect: DatabaseDialect;
  connect(): Promise<void>;
  close(): Promise<void>;
  listTables(): Promise<TableInfo[]>;
  describeTable(tableName: string): Promise<ColumnInfo[]>;
  query(sql: string, maxRows?: number): Promise<QueryResult>;
}
