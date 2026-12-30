import type { Cell, Column, Engine } from '../types';
import { literal, quoteIdent } from './quote';

export const formats = ['TSV', 'CSV', 'JSON', 'SQL Inserts', 'Markdown'] as const;
export type Format = (typeof formats)[number];

export const extensions: Record<Format, string> = { TSV: 'tsv', CSV: 'csv', JSON: 'json', 'SQL Inserts': 'sql', Markdown: 'md' };

export interface FormatContext {
  columns: string[];
  target: string;
  engine: Engine;
  metadata?: Column[];
}

function delimited(value: Cell, separator: string): string {
  if (value === null) {
    return '';
  }
  return value === '' || value.includes(separator) || /["\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

export function formatHeader(format: Format, { columns }: FormatContext): string {
  switch (format) {
    case 'CSV':
      return `${columns.map((c) => delimited(c, ',')).join(',')}\n`;
    case 'TSV':
      return `${columns.map((c) => delimited(c, '\t')).join('\t')}\n`;
    case 'JSON':
      return '[\n';
    case 'Markdown':
      return `| ${columns.map(markdown).join(' | ')} |\n|${columns.map(() => ' --- |').join('')}\n`;
    case 'SQL Inserts':
      return '';
  }
}

function markdown(value: Cell): string {
  return value === null ? 'NULL' : value.replaceAll('|', '\\|').replace(/\r?\n/g, '<br>');
}

export function formatRow(format: Format, row: Cell[], first: boolean, context: FormatContext): string {
  switch (format) {
    case 'CSV':
      return `${row.map((v) => delimited(v, ',')).join(',')}\n`;
    case 'TSV':
      return `${row.map((v) => delimited(v, '\t')).join('\t')}\n`;
    case 'JSON':
      return `${first ? '' : ',\n'}  {${context.columns.map((c, i) => `${JSON.stringify(c)}: ${JSON.stringify(row[i])}`).join(', ')}}`;
    case 'Markdown':
      return `| ${row.map(markdown).join(' | ')} |\n`;
    case 'SQL Inserts': {
      const columns = context.columns.map((c) => quoteIdent(c, context.engine)).join(', ');
      const values = row.map((v, i) => literal(v, context.engine, context.metadata?.[i])).join(', ');
      return `INSERT INTO ${context.target} (${columns}) VALUES (${values});\n`;
    }
  }
}

export function formatFooter(format: Format): string {
  return format === 'JSON' ? '\n]\n' : '';
}

export function formatRows(format: Format, rows: Cell[][], context: FormatContext, header: boolean): string {
  const body = rows.map((row, i) => formatRow(format, row, i === 0, context)).join('');
  if (!header && (format === 'TSV' || format === 'CSV')) {
    return body.replace(/\n$/, '');
  }
  return formatHeader(format, context) + body + formatFooter(format);
}
