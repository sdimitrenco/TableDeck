import type { Engine } from '../types';

export interface Segment {
  kind: 'code' | 'string' | 'identifier' | 'comment';
  start: number;
  end: number;
}

export interface Statement {
  text: string;
  start: number;
  end: number;
}

function quotedEnd(sql: string, start: number, quote: string, backslash: boolean): number {
  let i = start + 1;
  while (i < sql.length) {
    if (backslash && sql[i] === '\\') {
      i += 2;
    } else if (sql[i] === quote) {
      if (sql[i + 1] !== quote) {
        return i + 1;
      }
      i += 2;
    } else {
      i++;
    }
  }
  return sql.length;
}

function blockCommentEnd(sql: string, start: number, nested: boolean): number {
  let depth = 1;
  let i = start + 2;
  while (i < sql.length) {
    if (sql.startsWith('*/', i)) {
      i += 2;
      if (--depth === 0) {
        return i;
      }
    } else if (nested && sql.startsWith('/*', i)) {
      depth++;
      i += 2;
    } else {
      i++;
    }
  }
  return sql.length;
}

function lineEnd(sql: string, start: number): number {
  const end = sql.indexOf('\n', start);
  return end === -1 ? sql.length : end;
}

export function segments(sql: string, engine: Engine): Segment[] {
  const result: Segment[] = [];
  const postgres = engine === 'postgres';
  let codeStart = 0;
  let i = 0;

  const push = (kind: Segment['kind'], end: number) => {
    if (i > codeStart) {
      result.push({ kind: 'code', start: codeStart, end: i });
    }
    result.push({ kind, start: i, end });
    i = end;
    codeStart = end;
  };

  while (i < sql.length) {
    const char = sql[i];
    if (char === "'") {
      const escaped = postgres && /[eE]/.test(sql[i - 1] ?? '') && !/[\w$]/.test(sql[i - 2] ?? '');
      push('string', quotedEnd(sql, i, char, !postgres || escaped));
    } else if (char === '"') {
      push(postgres ? 'identifier' : 'string', quotedEnd(sql, i, char, !postgres));
    } else if (char === '`' && !postgres) {
      push('identifier', quotedEnd(sql, i, char, false));
    } else if (sql.startsWith('--', i) && (postgres || /\s|^$/.test(sql[i + 2] ?? ''))) {
      push('comment', lineEnd(sql, i));
    } else if (char === '#' && !postgres) {
      push('comment', lineEnd(sql, i));
    } else if (sql.startsWith('/*', i) && (postgres || !/[!M]/.test(sql[i + 2] ?? ''))) {
      push('comment', blockCommentEnd(sql, i, postgres));
    } else if (char === '$' && postgres && !/[\w$]/.test(sql[i - 1] ?? '')) {
      const tag = /^\$([A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 80))?.[0];
      if (tag) {
        const close = sql.indexOf(tag, i + tag.length);
        push('string', close === -1 ? sql.length : close + tag.length);
      } else {
        i++;
      }
    } else {
      i++;
    }
  }
  if (i > codeStart) {
    result.push({ kind: 'code', start: codeStart, end: i });
  }
  return result;
}

export function mask(sql: string, engine: Engine): string {
  return segments(sql, engine)
    .map(({ kind, start, end }) => {
      const text = sql.slice(start, end);
      return kind === 'string' || kind === 'comment' ? text.replace(/[^\n]/g, ' ') : text;
    })
    .join('');
}

export function splitStatements(sql: string, engine: Engine): Statement[] {
  const statements: Statement[] = [];
  let delimiter = ';';
  let start = 0;
  let hasCode = false;

  const flush = (end: number, next: number) => {
    if (hasCode) {
      const raw = sql.slice(start, end);
      const from = start + raw.length - raw.trimStart().length;
      const text = raw.trim();
      statements.push({ text, start: from, end: from + text.length });
    }
    start = next;
    hasCode = false;
  };

  for (const segment of segments(sql, engine)) {
    if (segment.kind === 'comment') {
      if (!hasCode) {
        start = segment.end;
      }
      continue;
    }
    if (segment.kind !== 'code') {
      hasCode = true;
      continue;
    }
    let i = segment.start;
    while (i < segment.end) {
      if (engine === 'mysql' && !hasCode && /d/i.test(sql[i])) {
        const directive = /^delimiter[ \t]+(\S+)[^\n]*/i.exec(sql.slice(i, lineEnd(sql, i)));
        if (directive) {
          delimiter = directive[1];
          i += directive[0].length;
          start = i;
          continue;
        }
      }
      if (sql.startsWith(delimiter, i)) {
        flush(i, i + delimiter.length);
        i += delimiter.length;
        continue;
      }
      if (/\S/.test(sql[i])) {
        hasCode = true;
      }
      i++;
    }
  }
  flush(sql.length, sql.length);
  return statements;
}

export function statementAt(statements: Statement[], offset: number, sql: string): Statement | undefined {
  const containing = statements.find((s) => offset >= s.start && offset <= s.end + 1);
  if (containing) {
    return containing;
  }
  const previous = statements.filter((s) => s.end < offset).pop();
  if (previous && !sql.slice(previous.end, offset).includes('\n')) {
    return previous;
  }
  return statements.find((s) => s.start > offset) ?? previous;
}

export function unsafeReason(sql: string, engine: Engine): string | null {
  const code = mask(sql, engine).trim();
  if (/^(drop|truncate)\b/i.test(code)) {
    return `${code.split(/\s+/)[0].toUpperCase()} statement`;
  }
  const dml = /^(?:with\b[\s\S]*?\)\s*)?(update|delete)\b/i.exec(code);
  if (dml && !/\bwhere\b/i.test(code.slice(dml[0].length))) {
    return `${dml[1].toUpperCase()} without WHERE`;
  }
  return null;
}
