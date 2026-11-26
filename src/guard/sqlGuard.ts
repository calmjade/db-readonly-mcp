export const MAX_QUERY_LENGTH = 8000;
export const DEFAULT_MAX_ROWS = 200;
export const HARD_MAX_ROWS = 1000;

export const ALLOWED_STATEMENTS = [
  'SELECT',
  'WITH',
  'EXPLAIN',
  'SHOW',
  'DESCRIBE',
] as const;

export type AllowedStatement = (typeof ALLOWED_STATEMENTS)[number];

const ALLOWED_STATEMENT_SET = new Set<string>(ALLOWED_STATEMENTS);

const BLOCKED_DML_DDL_KEYWORDS = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'ALTER',
  'CREATE',
  'TRUNCATE',
  'REPLACE',
  'MERGE',
  'GRANT',
  'REVOKE',
  'CALL',
  'EXEC',
  'EXECUTE',
  'ATTACH',
  'DETACH',
  'COPY',
  'VACUUM',
  'REINDEX',
  'SHUTDOWN',
  'RUNSCRIPT',
  'SCRIPT',
] as const;

const BLOCKED_DML_DDL_REGEX = new RegExp(
  `\\b(${BLOCKED_DML_DDL_KEYWORDS.join('|')})\\b`,
  'i',
);

const DANGEROUS_FUNCTIONS = [
  'LOAD_FILE',
  'pg_read_file',
  'pg_read_binary_file',
  'pg_ls_dir',
  'pg_stat_file',
  'FILE_READ',
  'FILE_WRITE',
  'CSVREAD',
  'CSVWRITE',
  'LINK_SCHEMA',
] as const;

const DANGEROUS_FUNCTIONS_REGEX = new RegExp(
  `\\b(${DANGEROUS_FUNCTIONS.join('|')})\\b`,
  'i',
);

const DANGEROUS_INTO_FILE_REGEX = /\bINTO\s+(?:OUTFILE|DUMPFILE)\b/i;
const WRITE_PRAGMA_REGEX = /\bPRAGMA\b[\s\S]*?=/i;

export interface SqlGuardResult {
  valid: boolean;
  statementType?: AllowedStatement;
  normalizedSql?: string;
  strippedSql?: string;
  reason?: string;
}

export class SqlGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqlGuardError';
  }
}

interface ScanSuccess {
  ok: true;
  stripped: string;
}

interface ScanFailure {
  ok: false;
  reason: string;
}

/**
 * Single-pass lexical scanner that removes `--` line comments, `/* ... * /` block comments,
 * and `'...'` single-quoted string literals (replacing them with `''`), while PRESERVING
 * `"..."` double-quoted and `` `...` `` backtick-quoted identifier contents so attempts
 * like `"FILE_READ"('/etc/passwd')` are still detected.
 */
export function stripCommentsAndLiterals(sql: string): ScanSuccess | ScanFailure {
  let out = '';
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i]!;
    const next = i + 1 < n ? sql[i + 1] : '';

    // Line comment: -- ...
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') {
        i++;
      }
      out += ' ';
      continue;
    }

    // Block comment: /* ... */
    if (ch === '/' && next === '*') {
      if (i + 2 < n && sql[i + 2] === '!') {
        return {
          ok: false,
          reason: 'Executable MySQL conditional comments (/*!) are not allowed.',
        };
      }
      i += 2;
      let closed = false;
      while (i < n) {
        if (sql[i] === '*' && i + 1 < n && sql[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        return { ok: false, reason: 'Unclosed block comment in SQL query.' };
      }
      out += ' ';
      continue;
    }

    // Single-quoted string literal: '...'
    if (ch === "'") {
      i++;
      let closed = false;
      while (i < n) {
        const c = sql[i]!;
        if (c === '\\') {
          // Skip escaped character (e.g. \' or \\)
          i += 2;
          continue;
        }
        if (c === "'") {
          if (i + 1 < n && sql[i + 1] === "'") {
            // SQL-standard escaped single quote ''
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        return {
          ok: false,
          reason: 'Unclosed single-quoted string literal in SQL query.',
        };
      }
      out += "''";
      continue;
    }

    // Double-quoted identifier: "..." — PRESERVE content
    if (ch === '"') {
      let ident = '"';
      i++;
      let closed = false;
      while (i < n) {
        const c = sql[i]!;
        ident += c;
        if (c === '"') {
          if (i + 1 < n && sql[i + 1] === '"') {
            ident += '"';
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        return {
          ok: false,
          reason: 'Unclosed double-quoted identifier in SQL query.',
        };
      }
      out += ident;
      continue;
    }

    // Backtick-quoted identifier: `...` — PRESERVE content
    if (ch === '`') {
      let ident = '`';
      i++;
      let closed = false;
      while (i < n) {
        const c = sql[i]!;
        ident += c;
        if (c === '`') {
          if (i + 1 < n && sql[i + 1] === '`') {
            ident += '`';
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        return {
          ok: false,
          reason: 'Unclosed backtick-quoted identifier in SQL query.',
        };
      }
      out += ident;
      continue;
    }

    out += ch;
    i++;
  }

  return { ok: true, stripped: out };
}

/**
 * Strips comments only (leaving string literals and identifiers intact) and removes at most
 * a single trailing semicolon so the original query can be safely executed after validation.
 */
function stripTrailingSemicolon(sql: string): string {
  return sql.trim().replace(/;\s*$/, '').trim();
}

/**
 * Validates that a SQL string is a single, safe, read-only statement.
 */
export function validateReadOnlySql(sql: string): SqlGuardResult {
  if (typeof sql !== 'string') {
    return { valid: false, reason: 'SQL query must be a string.' };
  }

  if (sql.length > MAX_QUERY_LENGTH) {
    return {
      valid: false,
      reason: `SQL query exceeds maximum allowed length of ${MAX_QUERY_LENGTH} characters.`,
    };
  }

  const trimmedRaw = sql.trim();
  if (trimmedRaw.length === 0) {
    return { valid: false, reason: 'SQL query cannot be empty.' };
  }

  const scan = stripCommentsAndLiterals(trimmedRaw);
  if (!scan.ok) {
    return { valid: false, reason: scan.reason };
  }

  // Allow at most one trailing semicolon
  const strippedWithoutTrailingSemi = scan.stripped
    .trim()
    .replace(/;\s*$/, '')
    .trim();

  if (strippedWithoutTrailingSemi.length === 0) {
    return {
      valid: false,
      reason: 'SQL query contains only comments or whitespace.',
    };
  }

  if (strippedWithoutTrailingSemi.includes(';')) {
    return {
      valid: false,
      reason: 'Multiple SQL statements (semicolon separation) are not allowed.',
    };
  }

  const firstTokenMatch = /^([A-Za-z_][A-Za-z0-9_]*)\b/.exec(
    strippedWithoutTrailingSemi,
  );
  if (!firstTokenMatch || !firstTokenMatch[1]) {
    return {
      valid: false,
      reason: `Query must begin with one of: ${ALLOWED_STATEMENTS.join(', ')}.`,
    };
  }

  const firstKeyword = firstTokenMatch[1].toUpperCase();
  if (!ALLOWED_STATEMENT_SET.has(firstKeyword)) {
    return {
      valid: false,
      reason: `Statement type '${firstKeyword}' is not allowed. Allowed: ${ALLOWED_STATEMENTS.join(', ')}.`,
    };
  }

  const dmlMatch = BLOCKED_DML_DDL_REGEX.exec(strippedWithoutTrailingSemi);
  if (dmlMatch) {
    return {
      valid: false,
      reason: `Blocked DML/DDL keyword detected: '${dmlMatch[1]!.toUpperCase()}'.`,
    };
  }

  if (WRITE_PRAGMA_REGEX.test(strippedWithoutTrailingSemi)) {
    return {
      valid: false,
      reason: 'Write PRAGMA statements (PRAGMA ... =) are not allowed.',
    };
  }

  const intoFileMatch = DANGEROUS_INTO_FILE_REGEX.exec(
    strippedWithoutTrailingSemi,
  );
  if (intoFileMatch) {
    return {
      valid: false,
      reason: `Blocked file export clause detected: '${intoFileMatch[0].toUpperCase()}'.`,
    };
  }

  const funcMatch = DANGEROUS_FUNCTIONS_REGEX.exec(strippedWithoutTrailingSemi);
  if (funcMatch) {
    return {
      valid: false,
      reason: `Blocked dangerous file/system function detected: '${funcMatch[1]}'.`,
    };
  }

  return {
    valid: true,
    statementType: firstKeyword as AllowedStatement,
    normalizedSql: stripTrailingSemicolon(trimmedRaw),
    strippedSql: strippedWithoutTrailingSemi,
  };
}

/**
 * Validates the SQL query and throws SqlGuardError if blocked.
 */
export function assertReadOnlySql(sql: string): {
  statementType: AllowedStatement;
  normalizedSql: string;
} {
  const result = validateReadOnlySql(sql);
  if (!result.valid || !result.normalizedSql || !result.statementType) {
    throw new SqlGuardError(result.reason ?? 'SQL query rejected by security guard.');
  }
  return {
    statementType: result.statementType,
    normalizedSql: result.normalizedSql,
  };
}

/**
 * Clamps maxRows into [1, HARD_MAX_ROWS], defaulting to DEFAULT_MAX_ROWS.
 */
export function clampMaxRows(maxRows?: number): number {
  if (maxRows === undefined || !Number.isFinite(maxRows)) {
    return DEFAULT_MAX_ROWS;
  }
  const intVal = Math.floor(maxRows);
  if (intVal < 1) {
    return 1;
  }
  if (intVal > HARD_MAX_ROWS) {
    return HARD_MAX_ROWS;
  }
  return intVal;
}

interface TopLevelLimitMatch {
  start: number;
  end: number;
  limitNum: number | 'ALL';
}

/**
 * Finds a top-level LIMIT clause (at parenthesis depth 0, outside comments and quotes).
 */
function findTopLevelLimit(sql: string): TopLevelLimitMatch | null {
  let depth = 0;
  let i = 0;
  const n = sql.length;
  let lastLimit: TopLevelLimitMatch | null = null;

  while (i < n) {
    const ch = sql[i]!;
    const next = i + 1 < n ? sql[i + 1] : '';

    if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && i + 1 < n && sql[i + 1] === '/')) {
        i++;
      }
      i += 2;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < n) {
        if (quote === "'" && sql[i] === '\\') {
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          if (i + 1 < n && sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === '(') {
      depth++;
      i++;
      continue;
    }

    if (ch === ')') {
      if (depth > 0) depth--;
      i++;
      continue;
    }

    if (depth === 0 && /[A-Za-z_]/.test(ch)) {
      const prev = i > 0 ? sql[i - 1]! : ' ';
      if (!/[A-Za-z0-9_]/.test(prev)) {
        const rest = sql.slice(i);
        const m = /^LIMIT\s+(\d+|ALL)\b/i.exec(rest);
        if (m && m[1]) {
          const valStr = m[1].toUpperCase();
          const numStart = i + m[0].indexOf(m[1]);
          const numEnd = numStart + m[1].length;
          lastLimit = {
            start: numStart,
            end: numEnd,
            limitNum: valStr === 'ALL' ? 'ALL' : Number.parseInt(valStr, 10),
          };
          i += m[0].length;
          continue;
        }
      }
    }

    i++;
  }

  return lastLimit;
}

/**
 * Enforces a row limit on SELECT / WITH queries while leaving EXPLAIN / SHOW / DESCRIBE
 * structurally untouched. Validates the query first.
 */
export function enforceRowLimit(
  sql: string,
  maxRows: number = DEFAULT_MAX_ROWS,
): string {
  const { statementType, normalizedSql } = assertReadOnlySql(sql);
  const capped = clampMaxRows(maxRows);

  if (statementType !== 'SELECT' && statementType !== 'WITH') {
    return normalizedSql;
  }

  const limitMatch = findTopLevelLimit(normalizedSql);
  if (!limitMatch) {
    return `${normalizedSql} LIMIT ${capped}`;
  }

  if (limitMatch.limitNum === 'ALL' || limitMatch.limitNum > capped) {
    return (
      normalizedSql.slice(0, limitMatch.start) +
      String(capped) +
      normalizedSql.slice(limitMatch.end)
    );
  }

  return normalizedSql;
}
