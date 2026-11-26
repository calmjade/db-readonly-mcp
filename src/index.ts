export {
  ALLOWED_STATEMENTS,
  DEFAULT_MAX_ROWS,
  HARD_MAX_ROWS,
  MAX_QUERY_LENGTH,
  SqlGuardError,
  assertReadOnlySql,
  clampMaxRows,
  enforceRowLimit,
  stripCommentsAndLiterals,
  validateReadOnlySql,
  type AllowedStatement,
  type SqlGuardResult,
} from './guard/sqlGuard.js';

export {
  SqliteAdapter,
  type SqliteAdapterOptions,
} from './adapters/sqliteAdapter.js';
export {
  MysqlAdapter,
  type MysqlAdapterOptions,
} from './adapters/mysqlAdapter.js';
export {
  PostgresAdapter,
  type PostgresAdapterOptions,
} from './adapters/postgresAdapter.js';
export type {
  ColumnInfo,
  DatabaseAdapter,
  DatabaseDialect,
  QueryResult,
  TableInfo,
} from './adapters/types.js';

export {
  AuditLogger,
  formatSqlPreview,
  type AuditEntry,
  type AuditEntryInput,
  type AuditLoggerOptions,
  type AuditStatus,
} from './audit/auditLogger.js';

export {
  createDbMcpServer,
  type CreateServerOptions,
} from './server.js';
