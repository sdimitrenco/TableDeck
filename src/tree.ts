import * as vscode from 'vscode';
import type { Connections } from './connections';
import { matchesFilter } from './sql/filter';
import type { DataSource, DbObject, ObjectKind, TableInfo } from './types';

export interface Location {
  sourceId: string;
  database: string;
  schema: string;
}

export type Node =
  | { type: 'source'; source: DataSource }
  | { type: 'database'; source: DataSource; database: string }
  | { type: 'schema'; source: DataSource; database: string; schema: string }
  | { type: 'folder'; label: string; children: Node[]; filterKey?: string }
  | { type: 'object'; source: DataSource; database: string; schema: string; object: DbObject }
  | { type: 'column'; source: DataSource; database: string; schema: string; table: DbObject; name: string; detail: string; icon: string; tooltip: string }
  | { type: 'detail'; label: string; detail: string; icon: string }
  | { type: 'error'; message: string };

export type ObjectNode = Extract<Node, { type: 'object' }>;
export type FolderNode = Extract<Node, { type: 'folder' }>;
export type ColumnNode = Extract<Node, { type: 'column' }>;

const folders: [ObjectKind, string][] = [
  ['table', 'tables'],
  ['view', 'views'],
  ['routine', 'routines'],
  ['sequence', 'sequences'],
];
const icons: Record<ObjectKind, string> = { table: 'table', view: 'eye', routine: 'symbol-method', sequence: 'list-ordered' };

export class Explorer implements vscode.TreeDataProvider<Node> {
  private emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private filters = new Map<string, string>();
  private parents = new WeakMap<Node, Node>();

  constructor(private connections: Connections) {
    connections.onDidChange(() => this.refresh());
  }

  refresh(node?: Node): void {
    this.emitter.fire(node);
  }

  filterOf(folder: FolderNode): string {
    return this.filters.get(folder.filterKey ?? '') ?? '';
  }

  setFilter(folder: FolderNode, text: string): void {
    if (!folder.filterKey || text === this.filterOf(folder)) {
      return;
    }
    if (text.trim()) {
      this.filters.set(folder.filterKey, text);
    } else {
      this.filters.delete(folder.filterKey);
    }
    this.refresh(folder);
  }

  getParent(node: Node): Node | undefined {
    return this.parents.get(node);
  }

  private visibleChildren(folder: FolderNode): Node[] {
    const filter = this.filterOf(folder);
    return filter ? folder.children.filter((child) => child.type === 'object' && matchesFilter(child.object.name, filter)) : folder.children;
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const { None, Collapsed, Expanded } = vscode.TreeItemCollapsibleState;
    const item = (label: string, state: vscode.TreeItemCollapsibleState, icon: string, description = '', context = '') => {
      const result = new vscode.TreeItem(label, state);
      result.iconPath = new vscode.ThemeIcon(icon);
      result.description = description;
      result.contextValue = context;
      return result;
    };
    switch (node.type) {
      case 'source': {
        const { source } = node;
        const result = item(source.name, Collapsed, this.connections.isConnected(source.id) ? 'server-environment' : 'server', source.readOnly ? 'read-only' : '', 'source');
        result.id = source.id;
        result.tooltip = `${source.engine === 'postgres' ? 'PostgreSQL' : 'MySQL / MariaDB'}\n${source.user}@${source.host}:${source.port}/${source.database}`;
        return result;
      }
      case 'database':
        return item(node.database, node.database === node.source.database ? Expanded : Collapsed, 'database', '', 'database');
      case 'schema':
        return item(node.schema, this.isDefaultSchema(node) ? Expanded : Collapsed, node.source.engine === 'postgres' ? 'symbol-namespace' : 'database', '', 'schema');
      case 'folder': {
        const filter = this.filterOf(node).trim();
        const total = node.children.length;
        const description = filter ? `${this.visibleChildren(node).length} of ${total}  "${filter}"` : String(total);
        const context = node.filterKey ? `folder.filterable${filter ? '.filtered' : ''}` : 'folder';
        return item(node.label, node.label === 'tables' ? Expanded : Collapsed, filter ? 'filter-filled' : 'folder', description, context);
      }
      case 'object': {
        const { object, source } = node;
        const expandable = object.kind === 'table' || object.kind === 'view';
        const materialized = object.detail === 'materialized';
        const suffix = source.readOnly || materialized ? '' : '.rw';
        const result = item(object.name, expandable ? Collapsed : None, icons[object.kind], [object.detail, object.comment].filter(Boolean).join('  '), `${object.kind}${suffix}`);
        result.tooltip = [object.name + object.detail, object.comment].filter(Boolean).join('\n');
        result.command = { command: 'tabledeck.activateObject', title: 'Open', arguments: [node] };
        return result;
      }
      case 'column': {
        const result = item(node.name, None, node.icon, node.detail, `column${node.source.readOnly || node.table.kind !== 'table' ? '' : '.rw'}`);
        result.tooltip = node.tooltip;
        return result;
      }
      case 'detail':
        return item(node.label, None, node.icon, node.detail);
      case 'error': {
        const result = item(node.message, None, 'error');
        result.tooltip = `${node.message}\nClick to try again`;
        result.command = { command: 'tabledeck.refresh', title: 'Try Again' };
        return result;
      }
    }
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!node) {
      return this.connections.sources.map((source) => ({ type: 'source', source }));
    }
    try {
      const children = await this.load(node);
      children.forEach((child) => this.parents.set(child, node));
      return children;
    } catch (error) {
      return [{ type: 'error', message: (error as Error).message || String(error) }];
    }
  }

  private isDefaultSchema(node: { source: DataSource; schema: string }): boolean {
    return node.schema === (node.source.engine === 'postgres' ? 'public' : node.source.database);
  }

  private async load(node: Node): Promise<Node[]> {
    switch (node.type) {
      case 'source': {
        const { source } = node;
        if (source.engine === 'mysql') {
          return this.schemas(source, source.database);
        }
        const databases = await this.connections.withMeta(source, source.database, (session, driver) => driver.databases(session));
        databases.sort((a, b) => Number(b === source.database) - Number(a === source.database));
        return databases.map((database) => ({ type: 'database', source, database }));
      }
      case 'database':
        return this.schemas(node.source, node.database);
      case 'schema': {
        const objects = await this.connections.withMeta(node.source, node.database, (session, driver) => driver.objects(session, node.schema));
        return folders
          .map(([kind, label]): Node & { type: 'folder' } => ({
            type: 'folder',
            label,
            filterKey: JSON.stringify([node.source.id, node.database, node.schema, kind]),
            children: objects.filter((o) => o.kind === kind).map((object): Node => ({ ...node, type: 'object', object })),
          }))
          .filter((folder) => folder.children.length > 0);
      }
      case 'folder':
        return this.visibleChildren(node);
      case 'object': {
        const info = await this.connections.withMeta(node.source, node.database, (session, driver) => driver.table(session, node.schema, node.object.name));
        return this.tableChildren(node, info);
      }
      default:
        return [];
    }
  }

  private async schemas(source: DataSource, database: string): Promise<Node[]> {
    const schemas = await this.connections.withMeta(source, database, (session, driver) => driver.schemas(session));
    if (source.engine === 'mysql') {
      schemas.sort((a, b) => Number(b === source.database) - Number(a === source.database));
    }
    return schemas.map((schema) => ({ type: 'schema', source, database, schema }));
  }

  private tableChildren(node: ObjectNode, info: TableInfo): Node[] {
    const foreign = new Set(info.foreignKeys.flatMap((k) => k.columns));
    const columns = info.columns.map(
      (c): Node => ({
        type: 'column',
        source: node.source,
        database: node.database,
        schema: node.schema,
        table: node.object,
        name: c.name,
        detail: [c.type, c.nullable ? '' : 'not null', c.defaultValue ? `= ${c.defaultValue}` : ''].filter(Boolean).join(' '),
        icon: info.key.includes(c.name) ? 'key' : foreign.has(c.name) ? 'references' : 'symbol-field',
        tooltip: [`${c.name}: ${c.type}`, c.comment].filter(Boolean).join('\n'),
      }),
    );
    const folder = (label: string, children: Node[]): Node[] => (children.length ? [{ type: 'folder', label, children }] : []);
    return [
      ...columns,
      ...folder('indexes', info.indexes.map((i) => ({ type: 'detail', label: i.name, detail: `(${i.columns.join(', ')})${i.primary ? ' primary' : i.unique ? ' unique' : ''}`, icon: i.unique ? 'key' : 'list-tree' }))),
      ...folder('foreign keys', info.foreignKeys.map((k) => ({ type: 'detail', label: k.name, detail: `(${k.columns.join(', ')}) → ${k.refTable} (${k.refColumns.join(', ')})`, icon: 'references' }))),
    ];
  }
}
