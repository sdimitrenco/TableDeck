import type { Engine } from '../types';
import { mask, segments, splitStatements } from './scan';

export interface TableReference {
  schema: string | null;
  table: string;
  alias: string;
}

export type CompletionContext =
  | { kind: 'member'; qualifier: string; tables: TableReference[] }
  | { kind: 'table' }
  | { kind: 'join'; tables: TableReference[] }
  | { kind: 'expression'; tables: TableReference[] };

const IDENT = '(?:"(?:[^"]|"")+"|`(?:[^`]|``)+`|[\\p{L}_][\\p{L}\\p{N}_$]*)';
const unquote = (text: string) => (/^["`]/.test(text) ? text.slice(1, -1).replaceAll(text[0] + text[0], text[0]) : text);
const reserved = new Set(
  'where on using set values select inner left right full cross join natural group order having limit offset union except intersect returning as when window for lateral straight_join force use ignore'.split(' '),
);

export function tableReferences(sql: string, engine: Engine): TableReference[] {
  const code = mask(sql, engine);
  const references: TableReference[] = [];
  const reference = `(${IDENT})(?:\\s*\\.\\s*(${IDENT}))?(?:\\s+(?:as\\s+)?(${IDENT}))?`;
  const add = (first: string, second: string | undefined, alias: string | undefined) => {
    const table = unquote(second ?? first);
    if (reserved.has(first.toLowerCase())) {
      return;
    }
    references.push({ schema: second ? unquote(first) : null, table, alias: alias && !reserved.has(alias.toLowerCase()) ? unquote(alias) : table });
  };
  for (const match of code.matchAll(new RegExp(`\\b(?:from|join|update|into)\\s+(?:only\\s+)?${reference}`, 'giu'))) {
    add(match[1], match[2], match[3]);
    const next = new RegExp(`^\\s*,\\s*${reference}`, 'iu');
    let rest = code.slice(match.index + match[0].length);
    for (let more = next.exec(rest); more && !reserved.has(match[3]?.toLowerCase() ?? ''); more = next.exec(rest)) {
      add(more[1], more[2], more[3]);
      rest = rest.slice(more[0].length);
    }
  }
  return references;
}

export function completionContext(sql: string, offset: number, engine: Engine): CompletionContext | null {
  const statement = splitStatements(sql, engine).find((s) => offset >= s.start && (offset <= s.end || !sql.slice(s.end, offset).trim()));
  const start = statement?.start ?? offset;
  const before = sql.slice(start, offset);
  const code = mask(before, engine);
  const last = segments(`${before}\0`, engine).at(-1);
  if (last?.kind === 'string' || last?.kind === 'comment') {
    return null;
  }
  const tables = tableReferences(statement?.text ?? '', engine);
  const member = new RegExp(`(${IDENT})\\s*\\.\\s*["\`]?[\\p{L}\\p{N}_$]*$`, 'u').exec(code);
  if (member) {
    return { kind: 'member', qualifier: unquote(member[1]), tables };
  }
  if (/\b(from|join|update|into|table|truncate|describe)\s+["`]?[\p{L}\p{N}_$]*$/iu.test(code) || /\bfrom\s[^()]*,\s*["`]?[\p{L}\p{N}_$]*$/iu.test(code.replace(/[\s\S]*\b(where|on|order|group|select|set|having)\b/i, ''))) {
    return { kind: 'table' };
  }
  if (/\bjoin\b[^()]*\bon\s+[\p{L}\p{N}_$]*$/iu.test(code)) {
    return { kind: 'join', tables: tableReferences(before.replace(/\bon\s+\S*$/i, ''), engine) };
  }
  return { kind: 'expression', tables };
}
