import { readFile } from 'node:fs/promises';
import initSqlJs, { type Database, type SqlJsStatic } from 'sql.js';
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

export interface SqliteAdapterOptions {
  filePath?: string;
  demo?: boolean;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

const DEMO_SEED_SQL = `
CREATE TABLE suppliers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  country TEXT NOT NULL,
  city TEXT NOT NULL,
  category TEXT NOT NULL,
  rating REAL NOT NULL,
  lead_time_days INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE products (
  id INTEGER PRIMARY KEY,
  sku TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  unit_price REAL NOT NULL,
  cost_price REAL NOT NULL,
  stock_qty INTEGER NOT NULL,
  reorder_level INTEGER NOT NULL
);

CREATE TABLE customers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  tier TEXT NOT NULL,
  region TEXT NOT NULL,
  country TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  order_no TEXT NOT NULL UNIQUE,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  quantity INTEGER NOT NULL,
  unit_price REAL NOT NULL,
  total_amount REAL NOT NULL,
  status TEXT NOT NULL,
  ordered_at TEXT NOT NULL,
  shipped_at TEXT
);

INSERT INTO suppliers (id, name, country, city, category, rating, lead_time_days, active) VALUES
  (1, 'Shenzhen Precision Components Ltd', 'China', 'Shenzhen', 'Electronics', 4.8, 7, 1),
  (2, 'Nordic Timber & Craft AB', 'Sweden', 'Gothenburg', 'Home & Office', 4.7, 14, 1),
  (3, 'Pacific Packaging Corp', 'USA', 'Seattle', 'Packaging', 4.5, 5, 1),
  (4, 'Kyoto Optical Works', 'Japan', 'Kyoto', 'Optics', 4.9, 10, 1),
  (5, 'Bavaria Industrial Motors GmbH', 'Germany', 'Munich', 'Hardware', 4.6, 12, 1),
  (6, 'Atlas Legacy Textiles', 'India', 'Surat', 'Apparel', 4.1, 18, 0);

INSERT INTO products (id, sku, name, category, supplier_id, unit_price, cost_price, stock_qty, reorder_level) VALUES
  (1, 'EL-1001', 'USB-C 100W GaN Charger', 'Electronics', 1, 49.99, 21.50, 320, 80),
  (2, 'EL-1002', 'Mechanical Keycap Switch Pack (90x)', 'Electronics', 1, 34.00, 13.20, 540, 100),
  (3, 'EL-1003', 'Thunderbolt 4 Pro Dock', 'Electronics', 1, 199.00, 98.00, 65, 30),
  (4, 'HO-2001', 'Solid Oak Monitor Stand', 'Home & Office', 2, 89.00, 39.00, 110, 25),
  (5, 'HO-2002', 'Ergonomic Birch Laptop Riser', 'Home & Office', 2, 64.50, 27.00, 42, 40),
  (6, 'PK-3001', 'Recycled Kraft Mailer Box (50-pack)', 'Packaging', 3, 28.00, 11.00, 900, 200),
  (7, 'PK-3002', 'Biodegradable Cushioning Roll', 'Packaging', 3, 42.00, 18.50, 185, 50),
  (8, 'OP-4001', '4K HDR Streaming Webcam', 'Optics', 4, 149.00, 68.00, 95, 25),
  (9, 'OP-4002', 'Anti-Glare Studio Ring Light', 'Optics', 4, 79.00, 31.00, 140, 35),
  (10, 'HW-5001', 'Brushless Desk Fan Motor Kit', 'Hardware', 5, 115.00, 54.00, 28, 30),
  (11, 'HW-5002', 'Precision Torque Screwdriver Set', 'Hardware', 5, 58.00, 24.00, 210, 45),
  (12, 'AP-6001', 'Organic Cotton Tech Hoodie', 'Apparel', 6, 55.00, 22.00, 15, 20);

INSERT INTO customers (id, name, email, tier, region, country, created_at) VALUES
  (1, 'Lin Wei', 'lin.wei@example.com', 'enterprise', 'APAC', 'China', '2025-01-12'),
  (2, 'Elena Rostova', 'elena.r@example.com', 'pro', 'EMEA', 'Germany', '2025-02-18'),
  (3, 'Marcus Vance', 'mvance@example.com', 'enterprise', 'NA', 'USA', '2025-03-04'),
  (4, 'Sora Takahashi', 'sora.t@example.com', 'pro', 'APAC', 'Japan', '2025-04-21'),
  (5, 'Chloe Martin', 'chloe.m@example.com', 'standard', 'EMEA', 'France', '2025-05-09'),
  (6, 'David Chen', 'dchen@example.com', 'pro', 'NA', 'Canada', '2025-06-15'),
  (7, 'Priya Nair', 'priya.n@example.com', 'enterprise', 'APAC', 'Singapore', '2025-07-02'),
  (8, 'Lucas Lindqvist', 'lucas.l@example.com', 'standard', 'EMEA', 'Sweden', '2025-08-19'),
  (9, 'Hannah Kim', 'hannah.k@example.com', 'pro', 'APAC', 'South Korea', '2025-09-25'),
  (10, 'Omar Hassan', 'omar.h@example.com', 'standard', 'EMEA', 'UAE', '2025-10-11');

INSERT INTO orders (id, order_no, customer_id, product_id, quantity, unit_price, total_amount, status, ordered_at, shipped_at) VALUES
  (1, 'ORD-2026-0001', 1, 3, 4, 199.00, 796.00, 'delivered', '2026-01-05T09:15:00Z', '2026-01-06T14:20:00Z'),
  (2, 'ORD-2026-0002', 2, 4, 2, 89.00, 178.00, 'delivered', '2026-01-08T11:30:00Z', '2026-01-09T10:00:00Z'),
  (3, 'ORD-2026-0003', 3, 1, 10, 49.99, 499.90, 'delivered', '2026-01-12T16:45:00Z', '2026-01-13T08:15:00Z'),
  (4, 'ORD-2026-0004', 4, 8, 3, 149.00, 447.00, 'delivered', '2026-01-18T06:20:00Z', '2026-01-19T12:10:00Z'),
  (5, 'ORD-2026-0005', 5, 2, 2, 34.00, 68.00, 'cancelled', '2026-01-22T14:00:00Z', NULL),
  (6, 'ORD-2026-0006', 6, 11, 5, 58.00, 290.00, 'delivered', '2026-02-01T18:05:00Z', '2026-02-02T15:30:00Z'),
  (7, 'ORD-2026-0007', 7, 3, 6, 199.00, 1194.00, 'delivered', '2026-02-06T03:50:00Z', '2026-02-07T09:40:00Z'),
  (8, 'ORD-2026-0008', 8, 5, 1, 64.50, 64.50, 'delivered', '2026-02-11T10:10:00Z', '2026-02-12T11:25:00Z'),
  (9, 'ORD-2026-0009', 9, 9, 4, 79.00, 316.00, 'shipped', '2026-02-15T07:35:00Z', '2026-02-16T13:00:00Z'),
  (10, 'ORD-2026-0010', 10, 6, 12, 28.00, 336.00, 'delivered', '2026-02-19T12:40:00Z', '2026-02-20T09:15:00Z'),
  (11, 'ORD-2026-0011', 1, 1, 8, 49.99, 399.92, 'shipped', '2026-02-24T08:00:00Z', '2026-02-25T16:10:00Z'),
  (12, 'ORD-2026-0012', 3, 8, 5, 149.00, 745.00, 'shipped', '2026-03-02T19:20:00Z', '2026-03-03T11:45:00Z'),
  (13, 'ORD-2026-0013', 7, 10, 3, 115.00, 345.00, 'processing', '2026-03-06T05:10:00Z', NULL),
  (14, 'ORD-2026-0014', 2, 11, 2, 58.00, 116.00, 'processing', '2026-03-08T13:25:00Z', NULL),
  (15, 'ORD-2026-0015', 4, 2, 6, 34.00, 204.00, 'delivered', '2026-03-10T04:55:00Z', '2026-03-11T08:30:00Z'),
  (16, 'ORD-2026-0016', 6, 7, 4, 42.00, 168.00, 'processing', '2026-03-12T17:15:00Z', NULL),
  (17, 'ORD-2026-0017', 9, 3, 2, 199.00, 398.00, 'processing', '2026-03-14T09:40:00Z', NULL),
  (18, 'ORD-2026-0018', 1, 4, 3, 89.00, 267.00, 'cancelled', '2026-03-15T11:05:00Z', NULL);
`;

export class SqliteAdapter implements DatabaseAdapter {
  readonly dialect = 'sqlite' as const;
  private readonly filePath?: string;
  private readonly demo: boolean;
  private sqlJs: SqlJsStatic | null = null;
  private db: Database | null = null;

  constructor(options: SqliteAdapterOptions) {
    if (!options.demo && !options.filePath) {
      throw new Error('SqliteAdapter requires either filePath or demo=true.');
    }
    this.filePath = options.filePath;
    this.demo = Boolean(options.demo);
  }

  private getDb(): Database {
    if (!this.db) {
      throw new Error('SQLite database is not connected. Call connect() first.');
    }
    return this.db;
  }

  async connect(): Promise<void> {
    if (this.db) return;

    this.sqlJs = await initSqlJs();

    if (this.demo) {
      this.db = new this.sqlJs.Database();
      this.db.run(DEMO_SEED_SQL);
    } else if (this.filePath) {
      const fileBuffer = await readFile(this.filePath);
      this.db = new this.sqlJs.Database(new Uint8Array(fileBuffer));
    }

    // Engine-level read-only safeguard
    this.getDb().run('PRAGMA query_only = ON;');
  }

  async close(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  async listTables(): Promise<TableInfo[]> {
    const db = this.getDb();
    const stmt = db.prepare(
      "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
    );

    const rawTables: Array<{ name: string; type: string }> = [];
    try {
      while (stmt.step()) {
        const row = stmt.getAsObject();
        rawTables.push({
          name: String(row['name']),
          type: String(row['type']),
        });
      }
    } finally {
      stmt.free();
    }

    const tables: TableInfo[] = [];
    for (const t of rawTables) {
      let rowCount: number | undefined;
      const countStmt = db.prepare(`SELECT COUNT(*) AS cnt FROM ${quoteIdent(t.name)}`);
      try {
        if (countStmt.step()) {
          const countRow = countStmt.getAsObject();
          rowCount = Number(countRow['cnt']);
        }
      } finally {
        countStmt.free();
      }

      tables.push({
        name: t.name,
        type: t.type,
        rowCount,
      });
    }

    return tables;
  }

  async describeTable(tableName: string): Promise<ColumnInfo[]> {
    const tables = await this.listTables();
    const exists = tables.some((t) => t.name === tableName);
    if (!exists) {
      throw new Error(`Table or view '${tableName}' does not exist.`);
    }

    const db = this.getDb();
    const stmt = db.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`);
    const columns: ColumnInfo[] = [];

    try {
      while (stmt.step()) {
        const row = stmt.getAsObject();
        columns.push({
          name: String(row['name']),
          type: String(row['type'] ?? ''),
          nullable: Number(row['notnull'] ?? 0) === 0,
          primaryKey: Number(row['pk'] ?? 0) > 0,
          defaultValue:
            row['dflt_value'] === null || row['dflt_value'] === undefined
              ? null
              : String(row['dflt_value']),
        });
      }
    } finally {
      stmt.free();
    }

    return columns;
  }

  async query(sql: string, maxRows?: number): Promise<QueryResult> {
    const db = this.getDb();
    const { statementType } = assertReadOnlySql(sql);
    const capped = clampMaxRows(maxRows);
    const executableSql = enforceRowLimit(sql, capped);

    const stmt = db.prepare(executableSql);
    try {
      const columns = stmt.getColumnNames();
      const rows: Record<string, unknown>[] = [];
      let truncated = false;

      while (stmt.step()) {
        if (rows.length >= capped) {
          truncated = true;
          break;
        }
        rows.push(stmt.getAsObject());
      }

      if (
        !truncated &&
        (statementType === 'SELECT' || statementType === 'WITH') &&
        rows.length === capped
      ) {
        // Check if query was capped at `capped` rows
        truncated = true;
      }

      return {
        columns,
        rows,
        rowCount: rows.length,
        truncated,
      };
    } finally {
      stmt.free();
    }
  }
}
