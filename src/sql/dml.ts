import type { Cell, Changes, Column, Engine, TableInfo } from '../types';
import { literal, qualified, quoteIdent } from './quote';

export interface Dml {
  sql: string;
  params: unknown[];
  preview: string;
}

function bind(value: Cell, engine: Engine, column: Column): unknown {
  if (value === null || engine === 'postgres') {
    return value;
  }
  if (column.binary && /^0x([0-9a-f]{2})*$/i.test(value)) {
    return Buffer.from(value.slice(2), 'hex');
  }
  if (column.bit && /^\d+$/.test(value)) {
    return { toSqlString: () => value };
  }
  return value;
}

class Writer {
  private parts: string[] = [];
  private previewParts: string[] = [];
  private params: unknown[] = [];

  constructor(private engine: Engine) {}

  raw(text: string): this {
    this.parts.push(text);
    this.previewParts.push(text);
    return this;
  }

  value(value: Cell, column: Column): this {
    this.params.push(bind(value, this.engine, column));
    this.parts.push(this.engine === 'postgres' ? `$${this.params.length}` : '?');
    this.previewParts.push(literal(value, this.engine, column));
    return this;
  }

  done(): Dml {
    return { sql: this.parts.join(''), params: this.params, preview: this.previewParts.join('') };
  }
}

function writeCondition(writer: Writer, table: TableInfo, original: Cell[], engine: Engine): void {
  const keyed = table.key.length > 0;
  const columns = keyed ? table.key.map((name) => table.columns.findIndex((c) => c.name === name)) : table.columns.map((_, i) => i);
  writer.raw(' WHERE ');
  columns.forEach((index, position) => {
    const column = table.columns[index];
    const name = quoteIdent(column.name, engine);
    if (position > 0) {
      writer.raw(' AND ');
    }
    if (keyed) {
      writer.raw(`${name} = `);
    } else {
      writer.raw(engine === 'postgres' ? `${name}::text IS NOT DISTINCT FROM ` : `${name} <=> `);
    }
    writer.value(original[index], column);
  });
}

export function buildDml(table: TableInfo, changes: Changes, engine: Engine): Dml[] {
  const target = qualified(table.schema, table.name, engine);
  const statements: Dml[] = [];

  for (const original of changes.deletes) {
    const writer = new Writer(engine).raw(`DELETE FROM ${target}`);
    writeCondition(writer, table, original, engine);
    statements.push(writer.done());
  }

  for (const { original, values } of changes.updates) {
    const writer = new Writer(engine).raw(`UPDATE ${target} SET `);
    Object.entries(values).forEach(([index, value], position) => {
      const column = table.columns[Number(index)];
      writer.raw(`${position ? ', ' : ''}${quoteIdent(column.name, engine)} = `).value(value, column);
    });
    writeCondition(writer, table, original, engine);
    statements.push(writer.done());
  }

  for (const values of changes.inserts) {
    const entries = Object.entries(values);
    const writer = new Writer(engine);
    if (entries.length === 0) {
      statements.push(writer.raw(`INSERT INTO ${target} ${engine === 'postgres' ? 'DEFAULT VALUES' : '() VALUES ()'}`).done());
      continue;
    }
    writer.raw(`INSERT INTO ${target} (${entries.map(([i]) => quoteIdent(table.columns[Number(i)].name, engine)).join(', ')}) VALUES (`);
    entries.forEach(([index, value], position) => {
      if (position > 0) {
        writer.raw(', ');
      }
      writer.value(value, table.columns[Number(index)]);
    });
    statements.push(writer.raw(')').done());
  }
  return statements;
}
