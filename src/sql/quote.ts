import type { Cell, Column, Engine } from '../types';

export function quoteIdent(name: string, engine: Engine): string {
  return engine === 'postgres' ? `"${name.replaceAll('"', '""')}"` : `\`${name.replaceAll('`', '``')}\``;
}

export function qualified(schema: string, name: string, engine: Engine): string {
  return `${quoteIdent(schema, engine)}.${quoteIdent(name, engine)}`;
}

export function literal(value: Cell, engine: Engine, column?: Column): string {
  if (value === null) {
    return 'NULL';
  }
  if (engine === 'mysql') {
    if (column?.binary && /^0x([0-9a-f]{2})+$/i.test(value)) {
      return value;
    }
    if (column?.bit && /^\d+$/.test(value)) {
      return value;
    }
    return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`;
  }
  const quoted = `'${value.replaceAll("'", "''")}'`;
  return value.includes('\\') ? `E${quoted.replaceAll('\\', '\\\\')}` : quoted;
}
