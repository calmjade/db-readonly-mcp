import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import initSqlJs from 'sql.js';
import { afterAll, describe, expect, it } from 'vitest';
import { SqliteAdapter } from '../src/adapters/sqliteAdapter.js';
import { SqlGuardError } from '../src/guard/sqlGuard.js';

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('SqliteAdapter (demo mode)', () => {
  it('seeds e-commerce & supply-chain dataset and supports read-only introspection & queries', async () => {
    const adapter = new SqliteAdapter({ demo: true });
    await adapter.connect();

    try {
      const tables = await adapter.listTables();
      expect(tables.map((t) => t.name)).toEqual([
        'customers',
        'orders',
        'products',
        'suppliers',
      ]);
      expect(tables.find((t) => t.name === 'customers')?.rowCount).toBe(10);
      expect(tables.find((t) => t.name === 'orders')?.rowCount).toBe(18);
      expect(tables.find((t) => t.name === 'products')?.rowCount).toBe(12);
      expect(tables.find((t) => t.name === 'suppliers')?.rowCount).toBe(6);

      const cols = await adapter.describeTable('orders');
      expect(cols.find((c) => c.name === 'id')?.primaryKey).toBe(true);
      expect(cols.find((c) => c.name === 'shipped_at')?.nullable).toBe(true);
      expect(cols.find((c) => c.name === 'order_no')?.nullable).toBe(false);

      await expect(adapter.describeTable('missing_table')).rejects.toThrow(
        /does not exist/,
      );

      const res = await adapter.query(
        `WITH customer_totals AS (
           SELECT c.name, SUM(o.total_amount) AS spend
           FROM orders o
           JOIN customers c ON c.id = o.customer_id
           WHERE o.status != 'cancelled'
           GROUP BY c.id, c.name
         )
         SELECT name, spend FROM customer_totals ORDER BY spend DESC`,
        5,
      );

      expect(res.columns).toEqual(['name', 'spend']);
      expect(res.rowCount).toBe(5);
      expect(res.truncated).toBe(true);
      expect(res.rows[0]?.['name']).toBeTruthy();

      // Zero-row query still returns column names
      const emptyRes = await adapter.query(
        "SELECT id, order_no FROM orders WHERE status = 'nonexistent'",
      );
      expect(emptyRes.columns).toEqual(['id', 'order_no']);
      expect(emptyRes.rowCount).toBe(0);
      expect(emptyRes.truncated).toBe(false);

      // Guard blocks writes
      await expect(
        adapter.query("DELETE FROM orders WHERE id = 1"),
      ).rejects.toThrow(SqlGuardError);
    } finally {
      await adapter.close();
    }
  });
});

describe('SqliteAdapter (file mode)', () => {
  it('opens an existing .sqlite file read-only without mutating disk bytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'db-readonly-mcp-sqlite-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'sample.sqlite');

    const SQL = await initSqlJs();
    const seedDb = new SQL.Database();
    seedDb.run('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL);');
    seedDb.run("INSERT INTO items (id, label) VALUES (1, 'alpha'), (2, 'beta');");
    const exported = seedDb.export();
    seedDb.close();
    writeFileSync(dbPath, Buffer.from(exported));
    const originalBytes = readFileSync(dbPath);

    const adapter = new SqliteAdapter({ filePath: dbPath });
    await adapter.connect();
    try {
      const tables = await adapter.listTables();
      expect(tables).toEqual([{ name: 'items', type: 'table', rowCount: 2 }]);

      const result = await adapter.query('SELECT id, label FROM items ORDER BY id');
      expect(result.rows).toEqual([
        { id: 1, label: 'alpha' },
        { id: 2, label: 'beta' },
      ]);
      expect(readFileSync(dbPath).equals(originalBytes)).toBe(true);
    } finally {
      await adapter.close();
    }
  });
});
