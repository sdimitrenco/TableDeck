import * as vscode from 'vscode';
import { SqlCompletion } from './completion';
import { Connections } from './connections';
import { Consoles } from './console';
import { openForm } from './form';
import { parseIdea } from './idea';
import { ResultsView } from './results';
import { qualified, quoteIdent } from './sql/quote';
import { TablePanel } from './tablePanel';
import { Explorer, type ColumnNode, type FolderNode, type Location, type Node, type ObjectNode } from './tree';
import type { DataSource, DbObject } from './types';

const DOUBLE_CLICK_MS = 450;
let connections: Connections;

export function activate(context: vscode.ExtensionContext): void {
  connections = new Connections(context);
  const explorer = new Explorer(connections);
  const results = new ResultsView(context.extensionUri);
  const consoles = new Consoles(context, connections, results);
  const completion = new SqlCompletion(connections, consoles);
  const services = { extensionUri: context.extensionUri, connections, consoles, showDdl };
  let lastClick: { node: Node; time: number } | null = null;

  const view = vscode.window.createTreeView('tabledeck.explorer', { treeDataProvider: explorer, showCollapseAll: true });
  context.subscriptions.push(
    view,
    consoles,
    vscode.window.registerWebviewViewProvider('tabledeck.results', results, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.languages.registerCompletionItemProvider('sql', completion, '.', ' '),
  );

  const command = (name: string, handler: (...args: any[]) => unknown) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(`tabledeck.${name}`, async (...args) => {
        try {
          await handler(...args);
        } catch (error) {
          void vscode.window.showErrorMessage((error as Error).message || String(error));
        }
      }),
    );

  function locationOf(node: Exclude<Node, { type: 'folder' | 'detail' | 'error' }>): Location {
    const { source } = node;
    return {
      sourceId: source.id,
      database: 'database' in node ? node.database : source.database,
      schema: 'schema' in node ? node.schema : source.engine === 'postgres' ? 'public' : source.database,
    };
  }

  async function showDdl(location: Location, object: DbObject): Promise<void> {
    const source = connections.get(location.sourceId);
    const content = await connections.withMeta(source, location.database, async (session, driver) => {
      const known = object.id ? object : (await driver.objects(session, location.schema)).find((o) => o.kind === object.kind && o.name === object.name);
      return driver.ddl(session, location.schema, known ?? object);
    });
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'sql', content }));
  }

  async function pickSource(): Promise<DataSource | undefined> {
    const { sources } = connections;
    if (!sources.length) {
      void vscode.window.showInformationMessage('Add a data source first.');
      return undefined;
    }
    if (sources.length === 1) {
      return sources[0];
    }
    return (await vscode.window.showQuickPick(sources.map((source) => ({ label: source.name, description: `${source.host}/${source.database}`, source })), { placeHolder: 'Data source' }))?.source;
  }

  async function pickLocation(node?: Node): Promise<Location | undefined> {
    if (node && 'source' in node) {
      return locationOf(node);
    }
    const source = await pickSource();
    return source && locationOf({ type: 'source', source });
  }

  async function modify(node: ObjectNode | ColumnNode, sql: string, title: string, confirmation?: string): Promise<void> {
    if (confirmation && (await vscode.window.showWarningMessage(title, { modal: true, detail: `${node.source.name}\n${sql}` }, confirmation)) !== confirmation) {
      return;
    }
    await connections.withMeta(node.source, node.database, (session) => session.query(sql));
    completion.clear();
    explorer.refresh();
  }

  command('addDataSource', () => openForm(context.extensionUri, connections));
  command('editDataSource', (node: Extract<Node, { type: 'source' }>) => openForm(context.extensionUri, connections, node.source));
  command('removeDataSource', async ({ source }: Extract<Node, { type: 'source' }>) => {
    if ((await vscode.window.showWarningMessage(`Remove the data source ${source.name}?`, { modal: true, detail: 'The database itself is not changed.' }, 'Remove')) === 'Remove') {
      await connections.remove(source.id);
    }
  });
  command('disconnect', ({ source }: Extract<Node, { type: 'source' }>) => connections.disconnect(source.id));
  command('refresh', (node?: Node) => {
    completion.clear();
    explorer.refresh(node);
  });
  command('filterObjects', async (folder: FolderNode) => {
    const input = vscode.window.createInputBox();
    input.title = `Filter ${folder.label}`;
    input.placeholder = 'Part of the name, or several parts separated by spaces';
    input.value = explorer.filterOf(folder);
    input.onDidChangeValue((text) => explorer.setFilter(folder, text));
    input.onDidAccept(() => input.hide());
    input.onDidHide(() => input.dispose());
    await view.reveal(folder, { select: false, focus: false, expand: true });
    input.show();
  });
  command('clearFilter', (folder: FolderNode) => explorer.setFilter(folder, ''));
  command('importIdea', () => importIdea());

  command('openConsole', async (node?: Node) => {
    const location = await pickLocation(node);
    if (location) {
      await consoles.open(location);
    }
  });
  command('newConsole', async (node?: Node) => {
    const location = await pickLocation(node);
    if (location) {
      await consoles.open(location, true);
    }
  });
  command('attach', async () => {
    const editor = vscode.window.activeTextEditor;
    const source = editor && (await pickSource());
    if (!editor || !source) {
      return;
    }
    let database = source.database;
    if (source.engine === 'postgres') {
      const names = await connections.withMeta(source, source.database, (session, driver) => driver.databases(session));
      database = (await vscode.window.showQuickPick(names, { placeHolder: 'Database' })) ?? '';
      if (!database) {
        return;
      }
    }
    const schemas = await connections.withMeta(source, database, (session, driver) => driver.schemas(session));
    const schema = await vscode.window.showQuickPick(schemas, { placeHolder: 'Schema' });
    if (schema) {
      await consoles.bind(editor.document.uri, { sourceId: source.id, database, schema });
    }
  });

  command('execute', () => consoles.execute('statement'));
  command('executeAll', () => consoles.execute('all'));
  command('explain', () => consoles.execute('explain'));
  command('cancel', () => consoles.cancel());
  command('toggleTx', () => consoles.toggleTransactionMode());
  command('commit', () => consoles.finish('COMMIT'));
  command('rollback', () => consoles.finish('ROLLBACK'));

  command('activateObject', async (node: ObjectNode) => {
    const now = Date.now();
    const double = lastClick?.node === node && now - lastClick.time < DOUBLE_CLICK_MS;
    lastClick = double ? null : { node, time: now };
    if (double) {
      await openObject(locationOf(node), node.object);
    }
  });
  command('openTable', (node: ObjectNode) => TablePanel.open(services, locationOf(node), node.object));
  command('showDdl', (node: ObjectNode) => showDdl(locationOf(node), node.object));
  command('copyName', (node: ObjectNode | ColumnNode) => {
    const { engine } = node.source;
    const name = node.type === 'object' ? qualified(node.schema, node.object.name, engine) : `${qualified(node.schema, node.table.name, engine)}.${quoteIdent(node.name, engine)}`;
    return vscode.env.clipboard.writeText(name);
  });
  command('findObject', async () => {
    const source = await pickSource();
    if (!source) {
      return;
    }
    const location = locationOf({ type: 'source', source });
    const load = async () =>
      connections.withMeta(source, source.database, async (session, driver) => {
        const system = /^(information_schema|pg_catalog|mysql|performance_schema|sys)$/;
        const schemas = (await driver.schemas(session)).filter((s) => !system.test(s));
        const items = [];
        for (const schema of schemas) {
          for (const object of await driver.objects(session, schema)) {
            items.push({ label: object.name, description: `${schema}  ${object.kind}`, detail: object.comment || undefined, schema, object });
          }
        }
        return items;
      });
    const choice = await vscode.window.showQuickPick(load(), { placeHolder: `Find in ${source.name}`, matchOnDescription: true });
    if (choice) {
      await openObject({ ...location, schema: choice.schema }, choice.object);
    }
  });

  command('renameObject', async (node: ObjectNode | ColumnNode) => {
    const { engine } = node.source;
    const old = node.type === 'object' ? node.object.name : node.name;
    const name = await vscode.window.showInputBox({ title: `Rename ${old}`, value: old });
    if (!name || name === old) {
      return;
    }
    if (node.type === 'column') {
      const table = qualified(node.schema, node.table.name, engine);
      await modify(node, `ALTER TABLE ${table} RENAME COLUMN ${quoteIdent(old, engine)} TO ${quoteIdent(name, engine)}`, `Rename column ${old} to ${name}?`, 'Rename');
      return;
    }
    const from = qualified(node.schema, old, engine);
    const sql =
      engine === 'mysql'
        ? `RENAME TABLE ${from} TO ${qualified(node.schema, name, engine)}`
        : `ALTER ${node.object.kind === 'view' ? 'VIEW' : 'TABLE'} ${from} RENAME TO ${quoteIdent(name, engine)}`;
    await modify(node, sql, `Rename ${old} to ${name}?`, 'Rename');
  });
  command('truncateTable', (node: ObjectNode) =>
    modify(node, `TRUNCATE TABLE ${qualified(node.schema, node.object.name, node.source.engine)}`, `Delete all rows from ${node.object.name}?`, 'Truncate'),
  );
  command('dropObject', (node: ObjectNode | ColumnNode) => {
    const { engine } = node.source;
    if (node.type === 'column') {
      return modify(node, `ALTER TABLE ${qualified(node.schema, node.table.name, engine)} DROP COLUMN ${quoteIdent(node.name, engine)}`, `Drop column ${node.name} and its data?`, 'Drop');
    }
    return modify(node, `DROP ${node.object.kind.toUpperCase()} ${qualified(node.schema, node.object.name, engine)}`, `Drop ${node.object.kind} ${node.object.name}?`, 'Drop');
  });

  function openObject(location: Location, object: DbObject): Promise<void> | void {
    return object.kind === 'table' || object.kind === 'view' ? TablePanel.open(services, location, object) : showDdl(location, object);
  }
}

async function importIdea(): Promise<void> {
  const found = await vscode.workspace.findFiles('**/.idea/dataSources.xml', '**/{node_modules,vendor}/**', 20);
  const browse = { label: '$(folder-opened) Browse…', uri: undefined as vscode.Uri | undefined };
  const items = [...found.map((uri) => ({ label: vscode.workspace.asRelativePath(uri), uri: uri as vscode.Uri | undefined })), browse];
  const choice = found.length ? await vscode.window.showQuickPick(items, { placeHolder: 'PhpStorm data sources file' }) : browse;
  if (!choice) {
    return;
  }
  const file = choice.uri ?? (await vscode.window.showOpenDialog({ title: 'Select .idea/dataSources.xml', filters: { 'Data sources': ['xml'] } }))?.[0];
  if (!file) {
    return;
  }
  const read = async (uri: vscode.Uri) => Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
  const local = await read(vscode.Uri.joinPath(file, '..', 'dataSources.local.xml')).catch(() => '');
  const { sources, skipped } = parseIdea(await read(file), local);
  const same = (a: Omit<DataSource, 'id'>, b: DataSource) => a.engine === b.engine && a.host === b.host && a.port === b.port && a.database === b.database && a.user === b.user;
  const fresh = sources.filter((source) => !connections.sources.some((existing) => same(source, existing)));
  for (const source of fresh) {
    await connections.save(source, null);
  }
  const notes = [`Imported ${fresh.length} data sources.`, 'Passwords are not stored in .idea, you will be asked on first connection.'];
  if (sources.length > fresh.length) {
    notes.push(`Already present: ${sources.length - fresh.length}.`);
  }
  if (skipped.length) {
    notes.push(`Skipped: ${skipped.join(', ')}.`);
  }
  void vscode.window.showInformationMessage(notes.join(' '));
}

export async function deactivate(): Promise<void> {
  await connections?.dispose();
}
