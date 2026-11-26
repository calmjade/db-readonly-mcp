import { describe, expect, it } from 'vitest';
import {
  assertReadOnlySql,
  clampMaxRows,
  DEFAULT_MAX_ROWS,
  enforceRowLimit,
  HARD_MAX_ROWS,
  MAX_QUERY_LENGTH,
  SqlGuardError,
  validateReadOnlySql,
} from '../src/guard/sqlGuard.js';

describe('sqlGuard — valid read-only queries', () => {
  const validQueries = [
    'SELECT * FROM customers',
    'select id, name from products where unit_price > 50;',
    '  WITH cte AS (SELECT id, total_amount FROM orders) SELECT * FROM cte  ',
    'EXPLAIN SELECT * FROM orders WHERE customer_id = 1',
    'SHOW TABLES',
    'DESCRIBE orders',
    "SELECT * FROM customers WHERE email = 'user;drop@example.com'",
    "SELECT '-- not a comment' AS a, '/* also literal */' AS b",
    "SELECT * FROM customers WHERE name = 'O''Brien'",
    'SELECT created_at, updated_at, deleted_flag FROM orders',
    '/* leading comment */ SELECT id FROM suppliers -- trailing comment',
  ];

  it.each(validQueries)('allows valid query: %s', (sql) => {
    const res = validateReadOnlySql(sql);
    expect(res.valid).toBe(true);
    expect(res.normalizedSql).toBeDefined();
    expect(res.statementType).toBeDefined();
  });
});

describe('sqlGuard — blocked attacks & unsafe queries', () => {
  const blockedCases: Array<[string, string]> = [
    ['empty string', '   '],
    ['comment-only query', '-- just a comment\n/* block */'],
    ['exceeds max length', `SELECT '${'a'.repeat(MAX_QUERY_LENGTH)}'`],
    ['multi-statement injection', 'SELECT * FROM orders; DROP TABLE orders'],
    ['double trailing semicolon', 'SELECT 1;;'],
    ['INSERT statement', "INSERT INTO customers (name) VALUES ('evil')"],
    ['UPDATE statement', "UPDATE orders SET status = 'cancelled'"],
    ['DELETE statement', 'DELETE FROM orders WHERE id = 1'],
    ['DROP statement', 'DROP TABLE customers'],
    ['ALTER statement', 'ALTER TABLE orders ADD COLUMN hack TEXT'],
    ['CREATE statement', 'CREATE TABLE evil (id INT)'],
    ['TRUNCATE statement', 'TRUNCATE TABLE orders'],
    ['REPLACE statement', "REPLACE INTO customers VALUES (1, 'x')"],
    ['MERGE statement', 'MERGE INTO orders USING customers ON 1=1 WHEN MATCHED THEN DELETE'],
    ['GRANT statement', 'GRANT ALL PRIVILEGES ON *.* TO root'],
    ['REVOKE statement', 'REVOKE SELECT ON orders FROM public'],
    ['CALL procedure', 'CALL dangerous_proc()'],
    ['EXEC procedure', 'EXEC sp_configure'],
    ['EXECUTE statement', 'EXECUTE immediate_cmd'],
    ['ATTACH database', "ATTACH DATABASE '/tmp/evil.db' AS evil"],
    ['DETACH database', 'DETACH DATABASE main'],
    ['COPY command', "COPY orders TO '/tmp/orders.csv'"],
    ['VACUUM command', 'VACUUM'],
    ['REINDEX command', 'REINDEX orders'],
    ['SHUTDOWN command', 'SHUTDOWN'],
    ['RUNSCRIPT command', "RUNSCRIPT FROM '/tmp/evil.sql'"],
    ['SCRIPT command', "SCRIPT TO '/tmp/dump.sql'"],
    ['write PRAGMA', 'PRAGMA writable_schema = ON'],
    ['CTE hiding DELETE', 'WITH d AS (DELETE FROM orders RETURNING *) SELECT * FROM d'],
    ['EXPLAIN hiding DELETE', 'EXPLAIN DELETE FROM orders'],
    ['MySQL conditional comment', 'SELECT 1 /*!50000 ; DROP TABLE orders */'],
    ['unclosed block comment', 'SELECT 1 /* unclosed'],
    ['unclosed single quote', "SELECT 'unclosed"],
    ['unclosed double-quoted identifier', 'SELECT "unclosed FROM orders'],
    ['unclosed backtick identifier', 'SELECT `unclosed FROM orders'],
    ['LOAD_FILE function', "SELECT LOAD_FILE('/etc/passwd')"],
    ['INTO OUTFILE', "SELECT * FROM customers INTO OUTFILE '/tmp/c.csv'"],
    ['INTO DUMPFILE', "SELECT * FROM customers INTO DUMPFILE '/tmp/c.bin'"],
    ['pg_read_file function', "SELECT pg_read_file('/etc/passwd')"],
    ['pg_read_binary_file function', "SELECT pg_read_binary_file('/etc/passwd')"],
    ['pg_ls_dir function', "SELECT pg_ls_dir('/etc')"],
    ['pg_stat_file function', "SELECT pg_stat_file('/etc/passwd')"],
    ['double-quoted FILE_READ bypass attempt', 'SELECT "FILE_READ"(\'/etc/passwd\')'],
    ['backtick-quoted FILE_WRITE bypass attempt', "SELECT `FILE_WRITE`('/tmp/x', 'y')"],
    ['CSVREAD function', "SELECT * FROM CSVREAD('/etc/passwd')"],
    ['CSVWRITE function', "SELECT CSVWRITE('/tmp/out.csv', 'SELECT 1')"],
    ['LINK_SCHEMA function', "SELECT LINK_SCHEMA('a', 'b', 'c', 'd', 'e', 'f')"],
  ];

  it.each(blockedCases)('blocks %s', (_label, sql) => {
    const res = validateReadOnlySql(sql);
    expect(res.valid).toBe(false);
    expect(res.reason).toBeTruthy();
    expect(() => assertReadOnlySql(sql)).toThrow(SqlGuardError);
  });
});

describe('sqlGuard — enforceRowLimit & clampMaxRows', () => {
  it('clamps maxRows with default 200 and hard cap 1000', () => {
    expect(clampMaxRows(undefined)).toBe(DEFAULT_MAX_ROWS);
    expect(clampMaxRows(0)).toBe(1);
    expect(clampMaxRows(-5)).toBe(1);
    expect(clampMaxRows(50)).toBe(50);
    expect(clampMaxRows(5000)).toBe(HARD_MAX_ROWS);
  });

  it('appends LIMIT when missing on SELECT and WITH queries', () => {
    expect(enforceRowLimit('SELECT * FROM orders;')).toBe(
      'SELECT * FROM orders LIMIT 200',
    );
    expect(
      enforceRowLimit('WITH a AS (SELECT * FROM orders LIMIT 5) SELECT * FROM a', 50),
    ).toBe('WITH a AS (SELECT * FROM orders LIMIT 5) SELECT * FROM a LIMIT 50');
  });

  it('keeps smaller LIMIT and caps oversized top-level LIMIT', () => {
    expect(enforceRowLimit('SELECT * FROM orders LIMIT 15', 200)).toBe(
      'SELECT * FROM orders LIMIT 15',
    );
    expect(enforceRowLimit('SELECT * FROM orders LIMIT 5000', 200)).toBe(
      'SELECT * FROM orders LIMIT 200',
    );
    expect(enforceRowLimit('SELECT * FROM orders LIMIT ALL', 100)).toBe(
      'SELECT * FROM orders LIMIT 100',
    );
  });

  it('does not append LIMIT to EXPLAIN, SHOW, or DESCRIBE', () => {
    expect(enforceRowLimit('EXPLAIN SELECT * FROM orders')).toBe(
      'EXPLAIN SELECT * FROM orders',
    );
    expect(enforceRowLimit('SHOW TABLES')).toBe('SHOW TABLES');
    expect(enforceRowLimit('DESCRIBE orders')).toBe('DESCRIBE orders');
  });
});
