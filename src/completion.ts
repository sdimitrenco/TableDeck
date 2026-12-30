import * as vscode from 'vscode';
import type { Connections } from './connections';
import type { Consoles } from './console';
import { completionContext, type TableReference } from './sql/context';
import { quoteIdent } from './sql/quote';
import type { Location } from './tree';
import type { DataSource, Engine, SchemaTable, TableInfo } from './types';

const keywords =
  'SELECT,FROM,WHERE,JOIN,LEFT JOIN,INNER JOIN,ON,AND,OR,NOT,IN,EXISTS,IS NULL,IS NOT NULL,LIKE,BETWEEN,GROUP BY,ORDER BY,HAVING,LIMIT,OFFSET,INSERT INTO,VALUES,UPDATE,SET,DELETE FROM,CREATE TABLE,ALTER TABLE,DROP TABLE,CREATE INDEX,DISTINCT,AS,CASE,WHEN,THEN,ELSE,END,UNION,UNION ALL,WITH,ASC,DESC,COUNT,SUM,AVG,MIN,MAX,COALESCE,CAST,NOW,BEGIN,COMMIT,ROLLBACK,EXPLAIN'.split(',');

type Binding = Location & { source: DataSource };

export class SqlCompletion implements vscode.CompletionItemProvider {
  private tables = new Map<string, Promise<SchemaTable[]>>();
  private schemas = new Map<string, Promise<string[]>>();
  private details = new Map<string, Promise<TableInfo>>();

  constructor(
    private connections: Connections,
    private consoles: Consoles,
  ) {
    connections.onDidChange(() => this.clear());
  }

  clear(): void {
    this.tables.clear();
    this.schemas.clear();
    this.details.clear();
  }

  async provideCompletionItems(document: vscode.TextDocument, position: vscode.Position): Promise<vscode.CompletionItem[]> {
    const binding = this.consoles.binding(document.uri);
    if (!binding) {
      return [];
    }
    const { source } = binding;
    const context = completionContext(document.getText(), document.offsetAt(position), source.engine);
    if (!context) {
      return [];
    }
    const schema = binding.schema || (source.engine === 'postgres' ? 'public' : source.database);
    switch (context.kind) {
      case 'member': {
        const reference = this.resolve(context.tables, context.qualifier);
        if (reference) {
          return this.columns(binding, schema, reference, false);
        }
        const schemas = await this.schemaNames(binding);
        return schemas.includes(context.qualifier) ? this.tableItems(await this.schemaTables(binding, context.qualifier), source.engine) : [];
      }
      case 'table': {
        const [tables, schemas] = await Promise.all([this.schemaTables(binding, schema), this.schemaNames(binding)]);
        return [...this.tableItems(tables, source.engine), ...schemas.map((name) => this.item(name, vscode.CompletionItemKind.Module, 'schema', source.engine, '2'))];
      }
      case 'join':
        return [...(await this.joinConditions(binding, schema, context.tables)), ...(await this.expression(binding, schema, context.tables))];
      case 'expression':
        return this.expression(binding, schema, context.tables);
    }
  }

  private async expression(binding: Binding, schema: string, tables: TableReference[]): Promise<vscode.CompletionItem[]> {
    const columns = (await Promise.all(tables.map((t) => this.columns(binding, schema, t, tables.length > 1)))).flat();
    const aliases = tables.map((t) => this.item(t.alias, vscode.CompletionItemKind.Variable, t.table, binding.source.engine, '1'));
    const words = keywords.map((word) => {
      const item = new vscode.CompletionItem(word, vscode.CompletionItemKind.Keyword);
      item.sortText = `3${word}`;
      return item;
    });
    return [...columns, ...aliases, ...words];
  }

  private async columns(binding: Binding, schema: string, reference: TableReference, showTable: boolean): Promise<vscode.CompletionItem[]> {
    const tables = await this.schemaTables(binding, reference.schema ?? schema);
    const table = tables.find((t) => t.name === reference.table) ?? tables.find((t) => t.name.toLowerCase() === reference.table.toLowerCase());
    return (table?.columns ?? []).map((column, index) => {
      const item = this.item(column.name, vscode.CompletionItemKind.Field, showTable ? `${column.type}  ${reference.alias}` : column.type, binding.source.engine, '0');
      item.sortText = `0${String(index).padStart(4, '0')}`;
      return item;
    });
  }

  private async joinConditions(binding: Binding, schema: string, tables: TableReference[]): Promise<vscode.CompletionItem[]> {
    const joined = tables.at(-1);
    if (!joined) {
      return [];
    }
    const { engine } = binding.source;
    const info = await this.tableInfo(binding, joined.schema ?? schema, joined.table).catch(() => null);
    if (!info) {
      return [];
    }
    const conditions: string[] = [];
    const name = (reference: TableReference, column: string) => `${this.ident(reference.alias, engine)}.${this.ident(column, engine)}`;
    for (const other of tables.slice(0, -1)) {
      for (const key of info.foreignKeys.filter((k) => k.refTable === other.table)) {
        conditions.push(key.columns.map((c, i) => `${name(joined, c)} = ${name(other, key.refColumns[i])}`).join(' AND '));
      }
      for (const key of info.referencedBy.filter((k) => k.table === other.table)) {
        conditions.push(key.columns.map((c, i) => `${name(other, c)} = ${name(joined, key.refColumns[i])}`).join(' AND '));
      }
    }
    return conditions.map((condition) => {
      const item = new vscode.CompletionItem(condition, vscode.CompletionItemKind.Reference);
      item.detail = 'foreign key';
      item.sortText = `!${condition}`;
      item.preselect = true;
      return item;
    });
  }

  private resolve(tables: TableReference[], qualifier: string): TableReference | undefined {
    const name = qualifier.toLowerCase();
    return tables.find((t) => t.alias.toLowerCase() === name) ?? tables.find((t) => t.table.toLowerCase() === name);
  }

  private tableItems(tables: SchemaTable[], engine: Engine): vscode.CompletionItem[] {
    return tables.map((t) => this.item(t.name, vscode.CompletionItemKind.Struct, `${t.columns.length} columns`, engine, '0'));
  }

  private item(label: string, kind: vscode.CompletionItemKind, detail: string, engine: Engine, order: string): vscode.CompletionItem {
    const item = new vscode.CompletionItem(label, kind);
    item.insertText = this.ident(label, engine);
    item.detail = detail;
    item.sortText = `${order}${label}`;
    return item;
  }

  private ident(name: string, engine: Engine): string {
    const plain = engine === 'postgres' ? /^[a-z_][a-z0-9_]*$/ : /^[A-Za-z_][A-Za-z0-9_]*$/;
    return plain.test(name) && !/^(user|order|group|table|column|select|from|where|desc|asc|key|index|default|check|limit|offset|end|references)$/i.test(name) ? name : quoteIdent(name, engine);
  }

  private cached<T>(cache: Map<string, Promise<T>>, key: unknown[], load: () => Promise<T>): Promise<T> {
    const id = JSON.stringify(key);
    let value = cache.get(id);
    if (!value) {
      value = load();
      value.catch(() => cache.delete(id));
      cache.set(id, value);
    }
    return value;
  }

  private schemaTables({ source, database }: Binding, schema: string): Promise<SchemaTable[]> {
    return this.cached(this.tables, [source.id, database, schema], () => this.connections.withMeta(source, database, (s, driver) => driver.schemaTables(s, schema)));
  }

  private schemaNames({ source, database }: Binding): Promise<string[]> {
    return this.cached(this.schemas, [source.id, database], () => this.connections.withMeta(source, database, (s, driver) => driver.schemas(s)));
  }

  private tableInfo({ source, database }: Binding, schema: string, table: string): Promise<TableInfo> {
    return this.cached(this.details, [source.id, database, schema, table], () => this.connections.withMeta(source, database, (s, driver) => driver.table(s, schema, table)));
  }
}
