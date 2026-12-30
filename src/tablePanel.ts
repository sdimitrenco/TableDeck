import * as vscode from 'vscode';
import type { Connections } from './connections';
import type { Consoles } from './console';
import type { Session } from './drivers/driver';
import { exportToFile } from './export';
import { buildDml, type Dml } from './sql/dml';
import type { Format } from './sql/format';
import { literal, qualified, quoteIdent } from './sql/quote';
import type { Location } from './tree';
import type { Cell, Changes, DataSource, DbObject, ForeignKey, GridColumn, TableInfo } from './types';
import { webviewHtml, webviewOptions } from './webviewHtml';

interface Services {
  extensionUri: vscode.Uri;
  connections: Connections;
  consoles: Consoles;
  showDdl(location: Location, object: DbObject): Promise<void>;
}

const panels = new Map<string, TablePanel>();

export class TablePanel {
  private panel: vscode.WebviewPanel;
  private session: Promise<Session> | null = null;
  private info!: TableInfo;
  private source: DataSource;
  private where = '';
  private orderBy = '';
  private sort: { column: string; descending: boolean }[] = [];
  private offset = 0;
  private pageSize = vscode.workspace.getConfiguration('tabledeck').get<number>('pageSize', 500);
  private pending: Changes | null = null;
  private busy = false;

  static open(services: Services, location: Location, object: DbObject, where = ''): void {
    const key = JSON.stringify([location, object.kind, object.name]);
    const existing = panels.get(key);
    if (existing && (!where || !existing.pending)) {
      existing.panel.reveal();
      if (where) {
        void existing.navigate(where);
      }
      return;
    }
    const panel = new TablePanel(services, location, object, where, () => {
      if (panels.get(key) === panel) {
        panels.delete(key);
      }
    });
    if (!existing) {
      panels.set(key, panel);
    }
  }

  private constructor(
    private services: Services,
    private location: Location,
    private object: DbObject,
    where: string,
    onDispose: () => void,
  ) {
    this.source = services.connections.get(location.sourceId);
    this.where = where;
    this.panel = vscode.window.createWebviewPanel('tabledeck.table', object.name, vscode.ViewColumn.Active, {
      ...webviewOptions(services.extensionUri),
      retainContextWhenHidden: true,
    });
    this.panel.webview.onDidReceiveMessage((message) => this.handle(message));
    this.panel.onDidDispose(() => {
      onDispose();
      void this.session?.then((session) => session.close()).catch(() => undefined);
      void this.offerPending();
    });
    this.panel.webview.html = webviewHtml(this.panel.webview, services.extensionUri, 'table');
  }

  private get engine() {
    return this.source.engine;
  }

  private get target(): string {
    return qualified(this.location.schema, this.object.name, this.engine);
  }

  private get editable(): boolean {
    return this.object.kind === 'table' && !this.source.readOnly;
  }

  private async navigate(where: string): Promise<void> {
    this.where = where;
    this.offset = 0;
    await this.run((session) => this.load(session));
  }

  private async offerPending(): Promise<void> {
    if (!this.pending) {
      return;
    }
    const sql = this.script(buildDml(this.info, this.pending, this.engine));
    const answer = await vscode.window.showWarningMessage(`${this.object.name} was closed with changes that were not submitted.`, 'Open Changes as SQL');
    if (answer) {
      await this.services.consoles.open(this.location, true, sql);
    }
  }

  private script(statements: Dml[]): string {
    return statements.map((s) => `${s.preview};\n`).join('');
  }

  private post(message: unknown): void {
    void this.panel.webview.postMessage(message);
  }

  private connect(): Promise<Session> {
    if (!this.session) {
      const mysql = this.engine === 'mysql';
      const opening = this.services.connections.open(this.source, mysql ? this.location.schema : this.location.database);
      this.session = opening;
      const forget = () => {
        if (this.session === opening) {
          this.session = null;
        }
      };
      opening.then((session) => session.onClose(forget), forget);
    }
    return this.session;
  }

  private async run(work: (session: Session) => Promise<void>): Promise<boolean> {
    if (this.busy) {
      return false;
    }
    this.busy = true;
    this.post({ type: 'busy', busy: true });
    let failure: string | null = null;
    try {
      await work(await this.connect());
    } catch (error) {
      failure = (error as Error).message || String(error);
    }
    this.busy = false;
    this.post({ type: 'busy', busy: false });
    if (failure !== null) {
      this.post({ type: 'status', text: failure, error: true });
    }
    return failure === null;
  }

  private async discardAllowed(dirty: boolean): Promise<boolean> {
    if (!dirty) {
      return true;
    }
    const answer = await vscode.window.showWarningMessage('Discard the changes that were not submitted?', { modal: true }, 'Discard');
    return answer === 'Discard';
  }

  private async handle(message: any): Promise<void> {
    switch (message.type) {
      case 'ready':
        await this.run((session) => this.load(session));
        break;
      case 'load':
        if (await this.discardAllowed(message.dirty)) {
          if (message.orderBy !== this.orderBy) {
            this.sort = [];
          }
          this.where = message.where.trim();
          this.orderBy = message.orderBy.trim();
          this.offset = message.offset;
          this.pageSize = message.pageSize;
          await this.run((session) => this.load(session));
        }
        break;
      case 'sort':
        if (await this.discardAllowed(message.dirty)) {
          this.where = message.where.trim();
          this.toggleSort(message.column, message.additive);
          this.offset = 0;
          await this.run((session) => this.load(session));
        }
        break;
      case 'last':
        if (await this.discardAllowed(message.dirty)) {
          await this.run(async (session) => {
            const total = await this.count(session);
            this.offset = Math.max(0, Math.floor((total - 1) / this.pageSize) * this.pageSize);
            await this.load(session);
            this.post({ type: 'count', total });
          });
        }
        break;
      case 'count':
        await this.run(async (session) => this.post({ type: 'count', total: await this.count(session) }));
        break;
      case 'cancel':
        await (await this.session)?.cancel();
        break;
      case 'pending':
        this.pending = message.changes;
        this.panel.title = `${this.object.name}${this.pending ? ' ●' : ''}`;
        break;
      case 'preview': {
        const document = await vscode.workspace.openTextDocument({ language: 'sql', content: this.script(buildDml(this.info, message.changes, this.engine)) });
        await vscode.window.showTextDocument(document, vscode.ViewColumn.Beside);
        break;
      }
      case 'submit':
        await this.submit(message.changes);
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(message.text);
        break;
      case 'export':
        await this.export(message.format);
        break;
      case 'ddl':
        await this.services.showDdl(this.location, this.object);
        break;
      case 'foreign': {
        const name = this.info?.columns[message.column]?.name;
        const key = this.info?.foreignKeys.find((k) => k.columns.includes(name));
        if (key) {
          this.follow(key, message.row, false);
        }
        break;
      }
      case 'related':
        await this.related(message.row);
        break;
    }
  }

  private toggleSort(column: string, additive: boolean): void {
    const current = this.sort.find((s) => s.column === column);
    const next = !current ? { column, descending: false } : current.descending ? null : { column, descending: true };
    if (additive) {
      this.sort = current ? this.sort.flatMap((s) => (s === current ? (next ? [next] : []) : [s])) : [...this.sort, next!];
    } else {
      this.sort = next ? [next] : [];
    }
    this.orderBy = this.sort.map((s) => `${quoteIdent(s.column, this.engine)}${s.descending ? ' DESC' : ''}`).join(', ');
  }

  private select(columns: string): string {
    return `SELECT ${columns} FROM ${this.target}${this.where ? ` WHERE (${this.where}\n)` : ''}`;
  }

  private ordered(): string {
    const order = this.orderBy || this.info.key.map((k) => quoteIdent(k, this.engine)).join(', ');
    return `${this.select('*')}${order ? ` ORDER BY ${order}\n` : ''}`;
  }

  private async count(session: Session): Promise<number> {
    const [{ rows }] = await session.query(this.select('count(*)'));
    return Number(rows[0][0]);
  }

  private async load(session: Session): Promise<void> {
    this.info = await this.services.connections.driver(this.source).table(session, this.location.schema, this.object.name);
    const started = performance.now();
    const [{ fields, rows }] = await session.query(`${this.ordered()} LIMIT ${this.pageSize + 1} OFFSET ${this.offset}`);
    const elapsed = Math.round(performance.now() - started);
    const foreign = new Set(this.info.foreignKeys.flatMap((k) => k.columns));
    const metadata = fields.map((f) => this.info.columns.find((c) => c.name === f.name)!);
    this.info.columns = metadata;
    const columns = metadata.map(
      (c): GridColumn => ({ name: c.name, type: c.type, nullable: c.nullable, options: c.options, key: this.info.key.includes(c.name), foreign: foreign.has(c.name) }),
    );
    const keyless = this.editable && !this.info.key.length ? '. No unique key: rows are matched by all their values' : '';
    this.pending = null;
    this.panel.title = this.object.name;
    this.post({
      type: 'data',
      columns,
      metadata,
      rows: rows.slice(0, this.pageSize),
      offset: this.offset,
      hasMore: rows.length > this.pageSize,
      editable: this.editable,
      target: this.target,
      engine: this.engine,
      where: this.where,
      orderBy: this.orderBy,
      sort: this.sort,
      pageSize: this.pageSize,
      note: `${Math.min(rows.length, this.pageSize)} rows in ${elapsed} ms${keyless}`,
    });
  }

  private async submit(changes: Changes): Promise<void> {
    if (!this.editable) {
      return;
    }
    const statements = buildDml(this.info, changes, this.engine);
    const submitted = await this.run(async (session) => {
      await session.query('BEGIN');
      try {
        for (const statement of statements) {
          const [{ affected }] = await session.query(statement.sql, { params: statement.params });
          if (affected !== 1) {
            throw new Error(`Nothing was saved. Expected to change 1 row but matched ${affected}: ${statement.preview}`);
          }
        }
        await session.query('COMMIT');
      } catch (error) {
        await session.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      this.pending = null;
    });
    if (submitted) {
      await this.run((session) => this.load(session));
    }
  }

  private async export(format: Format): Promise<void> {
    if (!this.info) {
      return;
    }
    await this.run((session) =>
      exportToFile(this.object.name, format, { target: this.target, engine: this.engine, metadata: this.info.columns }, (start, write) =>
        session.stream(this.ordered(), (fields) => start(fields.map((f) => f.name)), write),
      ),
    );
  }

  private follow(key: ForeignKey, row: Cell[], incoming: boolean): void {
    const own = incoming ? key.refColumns : key.columns;
    const other = incoming ? key.columns : key.refColumns;
    const values = own.map((name) => row[this.info.columns.findIndex((c) => c.name === name)]);
    if (values.includes(null)) {
      void vscode.window.showInformationMessage(`${own.join(', ')} is NULL, there is no related row.`);
      return;
    }
    const where = other.map((name, i) => `${quoteIdent(name, this.engine)} = ${literal(values[i], this.engine, this.info.columns.find((c) => c.name === own[i]))}`).join(' AND ');
    const name = incoming ? key.table : key.refTable;
    const schema = incoming ? key.schema : key.refSchema;
    TablePanel.open(this.services, { ...this.location, schema }, { kind: 'table', name, detail: '', comment: '', id: '' }, where);
  }

  private async related(row: Cell[]): Promise<void> {
    const item = (key: ForeignKey, incoming: boolean) => ({
      label: incoming ? `$(arrow-left) ${key.table}` : `$(arrow-right) ${key.refTable}`,
      description: incoming ? `${key.columns.join(', ')} → ${key.refColumns.join(', ')}` : key.columns.join(', '),
      key,
      incoming,
    });
    const items = [...this.info.foreignKeys.map((k) => item(k, false)), ...this.info.referencedBy.map((k) => item(k, true))];
    if (!items.length) {
      void vscode.window.showInformationMessage(`${this.object.name} has no foreign keys in either direction.`);
      return;
    }
    const choice = await vscode.window.showQuickPick(items, { placeHolder: 'Go to related rows', matchOnDescription: true });
    if (choice) {
      this.follow(choice.key, row, choice.incoming);
    }
  }
}
