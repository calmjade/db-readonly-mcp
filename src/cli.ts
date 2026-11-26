#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { MysqlAdapter } from './adapters/mysqlAdapter.js';
import { PostgresAdapter } from './adapters/postgresAdapter.js';
import { SqliteAdapter } from './adapters/sqliteAdapter.js';
import type { DatabaseAdapter } from './adapters/types.js';
import { AuditLogger } from './audit/auditLogger.js';
import { clampMaxRows, DEFAULT_MAX_ROWS, HARD_MAX_ROWS } from './guard/sqlGuard.js';
import { createDbMcpServer } from './server.js';

export interface CliConfig {
  mode: 'demo' | 'sqlite' | 'mysql' | 'postgres';
  target?: string;
  maxRows: number;
  auditLogPath?: string;
  help: boolean;
}

const HELP_TEXT = `db-readonly-mcp — Generic Read-Only Database MCP Server (SQLite / MySQL / PostgreSQL)

Usage:
  db-readonly-mcp --demo [options]
  db-readonly-mcp --sqlite <path> [options]
  db-readonly-mcp --mysql <url> [options]
  db-readonly-mcp --postgres <url> [options]

Database Modes (choose exactly one):
  --demo               Start with a built-in in-memory e-commerce & supply-chain SQLite dataset
  --sqlite <path>      Open an existing SQLite (.sqlite / .db) file in read-only mode
  --mysql <url>        Connect to MySQL (e.g. mysql://user:pass@localhost:3306/dbname)
  --postgres <url>     Connect to PostgreSQL (e.g. postgres://user:pass@localhost:5432/dbname)

Options:
  --max-rows <n>       Default maximum rows per query (default: ${DEFAULT_MAX_ROWS}, hard cap: ${HARD_MAX_ROWS})
  --audit-log <path>   Write structured JSONL query audit logs to the specified file
  -h, --help           Show this help message and exit
`;

export function parseCliArgs(argv: string[]): CliConfig {
  let mode: CliConfig['mode'] | undefined;
  let target: string | undefined;
  let maxRows = DEFAULT_MAX_ROWS;
  let auditLogPath: string | undefined;
  let help = false;

  const setMode = (newMode: CliConfig['mode'], value?: string) => {
    if (mode !== undefined) {
      throw new Error(
        'Only one database source flag may be specified (--demo, --sqlite, --mysql, or --postgres).',
      );
    }
    mode = newMode;
    target = value;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }

    if (arg === '--demo') {
      setMode('demo');
      continue;
    }

    const requireValue = (flag: string): string => {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error(`Missing value for flag ${flag}.`);
      }
      i++;
      return next;
    };

    if (arg === '--sqlite') {
      setMode('sqlite', requireValue('--sqlite'));
    } else if (arg === '--mysql') {
      setMode('mysql', requireValue('--mysql'));
    } else if (arg === '--postgres') {
      setMode('postgres', requireValue('--postgres'));
    } else if (arg === '--max-rows') {
      const raw = requireValue('--max-rows');
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isFinite(parsed) || parsed < 1 || String(parsed) !== raw.trim()) {
        throw new Error(`Invalid --max-rows value '${raw}'. Expected a positive integer.`);
      }
      maxRows = clampMaxRows(parsed);
    } else if (arg === '--audit-log') {
      auditLogPath = requireValue('--audit-log');
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (help) {
    return {
      mode: mode ?? 'demo',
      target,
      maxRows,
      auditLogPath,
      help: true,
    };
  }

  if (!mode) {
    throw new Error(
      'Missing database source. Specify one of --demo, --sqlite <path>, --mysql <url>, or --postgres <url>.',
    );
  }

  return {
    mode,
    target,
    maxRows,
    auditLogPath,
    help: false,
  };
}

export function createAdapterFromConfig(config: CliConfig): DatabaseAdapter {
  switch (config.mode) {
    case 'demo':
      return new SqliteAdapter({ demo: true });
    case 'sqlite':
      return new SqliteAdapter({ filePath: config.target });
    case 'mysql':
      return new MysqlAdapter({ uri: config.target ?? '' });
    case 'postgres':
      return new PostgresAdapter({ connectionString: config.target ?? '' });
  }
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  let config: CliConfig;
  try {
    config = parseCliArgs(argv);
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    console.error(HELP_TEXT);
    process.exit(1);
  }

  if (config.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  const adapter = createAdapterFromConfig(config);
  const auditLogger = new AuditLogger({ filePath: config.auditLogPath });

  await adapter.connect();

  const mcpServer = createDbMcpServer({
    adapter,
    auditLogger,
    defaultMaxRows: config.maxRows,
  });

  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);

  console.error(
    `[db-readonly-mcp] Listening on stdio (dialect=${adapter.dialect}, mode=${config.mode}, maxRows=${config.maxRows})`,
  );

  const shutdown = async () => {
    try {
      await mcpServer.close();
      await adapter.close();
    } catch {
      // Ignore shutdown errors
    }
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown());
  process.once('SIGTERM', () => void shutdown());
}

let isEntryPoint = false;
if (process.argv[1] !== undefined) {
  try {
    isEntryPoint = import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    isEntryPoint = import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isEntryPoint) {
  runCli().catch((err) => {
    console.error(
      `[db-readonly-mcp] Fatal error: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  });
}
