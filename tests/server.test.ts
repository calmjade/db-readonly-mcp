import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteAdapter } from '../src/adapters/sqliteAdapter.js';
import { AuditLogger } from '../src/audit/auditLogger.js';
import { createDbMcpServer } from '../src/server.js';

describe('MCP Server integration (InMemoryTransport)', () => {
  let adapter: SqliteAdapter | null = null;
  let client: Client | null = null;

  afterEach(async () => {
    await client?.close().catch(() => {});
    await adapter?.close().catch(() => {});
    client = null;
    adapter = null;
  });

  it('exposes all 4 tools, executes read-only queries, and audits blocked attempts', async () => {
    adapter = new SqliteAdapter({ demo: true });
    await adapter.connect();

    const auditLogger = new AuditLogger();
    const server = createDbMcpServer({ adapter, auditLogger, defaultMaxRows: 50 });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test-client', version: '1.0.0' });

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const toolsResult = await client.listTools();
    const toolNames = toolsResult.tools.map((t) => t.name).sort();
    expect(toolNames).toEqual([
      'describe_table',
      'list_tables',
      'query_readonly',
      'sample_rows',
    ]);

    const listRes = await client.callTool({ name: 'list_tables', arguments: {} });
    const listText = (listRes.content as Array<{ type: string; text: string }>)[0]!.text;
    const listJson = JSON.parse(listText) as {
      dialect: string;
      tableCount: number;
      tables: Array<{ name: string }>;
    };
    expect(listJson.dialect).toBe('sqlite');
    expect(listJson.tableCount).toBe(4);

    const descRes = await client.callTool({
      name: 'describe_table',
      arguments: { tableName: 'products' },
    });
    const descJson = JSON.parse(
      (descRes.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { columns: Array<{ name: string }> };
    expect(descJson.columns.some((c) => c.name === 'sku')).toBe(true);

    const sampleRes = await client.callTool({
      name: 'sample_rows',
      arguments: { tableName: 'orders', limit: 4 },
    });
    const sampleJson = JSON.parse(
      (sampleRes.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { rowCount: number; rows: unknown[] };
    expect(sampleJson.rowCount).toBe(4);
    expect(sampleJson.rows).toHaveLength(4);

    // Table name injection rejected in sample_rows
    const badSampleRes = await client.callTool({
      name: 'sample_rows',
      arguments: { tableName: 'orders; DROP TABLE orders' },
    });
    expect(badSampleRes.isError).toBe(true);

    // Valid analytical query
    const queryRes = await client.callTool({
      name: 'query_readonly',
      arguments: {
        sql: "SELECT status, COUNT(*) AS cnt FROM orders GROUP BY status ORDER BY cnt DESC",
      },
    });
    expect(queryRes.isError).toBeFalsy();
    const queryJson = JSON.parse(
      (queryRes.content as Array<{ type: string; text: string }>)[0]!.text,
    ) as { rowCount: number; rows: Array<{ status: string; cnt: number }> };
    expect(queryJson.rowCount).toBeGreaterThan(0);

    // Blocked attack query
    const blockedRes = await client.callTool({
      name: 'query_readonly',
      arguments: { sql: 'SELECT "FILE_READ"(\'/etc/passwd\')' },
    });
    expect(blockedRes.isError).toBe(true);
    expect(
      (blockedRes.content as Array<{ type: string; text: string }>)[0]!.text,
    ).toContain('blocked');

    const auditEntries = auditLogger.getEntries();
    const blockedAudit = auditEntries.find((e) => e.status === 'blocked');
    expect(blockedAudit).toBeDefined();
    expect(blockedAudit?.tool).toBe('query_readonly');
    expect(blockedAudit?.blockedReason).toContain('FILE_READ');
  });
});
