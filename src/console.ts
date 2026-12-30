import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Connections } from './connections';
import type { Session } from './drivers/driver';
import type { ResultsView } from './results';
import { quoteIdent } from './sql/quote';
import { splitStatements, statementAt, unsafeReason, type Statement } from './sql/scan';
import type { Location } from './tree';
import type { DataSource } from './types';

const BINDINGS_KEY = 'consoleBindings';

interface State {
  session?: Session;
  running: boolean;
  manual: boolean;
  inTransaction: boolean;
}

export class Consoles implements vscode.Disposable {
  private states = new Map<string, State>();
  private status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  private diagnostics = vscode.languages.createDiagnosticCollection('tabledeck');
  private subscriptions: vscode.Disposable[];

  constructor(
    private context: vscode.ExtensionContext,
    private connections: Connections,
    private results: ResultsView,
  ) {
    this.status.command = 'tabledeck.toggleTx';
    this.subscriptions = [
      this.status,
      this.diagnostics,
      vscode.window.onDidChangeActiveTextEditor(() => this.updateContext()),
      vscode.workspace.onDidCloseTextDocument((document) => this.release(document.uri)),
      vscode.workspace.onDidChangeTextDocument(({ document }) => this.diagnostics.delete(document.uri)),
      connections.onDidChange(() => this.updateContext()),
    ];
    this.updateContext();
  }

  dispose(): void {
    this.subscriptions.forEach((s) => s.dispose());
  }

  binding(uri: vscode.Uri): (Location & { source: DataSource }) | undefined {
    const location = this.bindings()[uri.toString()];
    const source = location && this.connections.find(location.sourceId);
    return source && { ...location, source };
  }

  async bind(uri: vscode.Uri, location: Location): Promise<void> {
    await this.context.globalState.update(BINDINGS_KEY, { ...this.bindings(), [uri.toString()]: location });
    await this.release(uri);
    this.updateContext();
  }

  async open(location: Location, fresh = false, content = ''): Promise<void> {
    const source = this.connections.get(location.sourceId);
    const folder = vscode.Uri.joinPath(this.context.globalStorageUri, 'consoles', source.id);
    await vscode.workspace.fs.createDirectory(folder);
    const scope = [location.database, location.schema].filter(Boolean).join('.') || 'default';
    const base = `${source.name}_${scope}`.replace(/[^\p{L}\p{N}_.@-]+/gu, '_').slice(0, 120);
    const existing = new Set((await vscode.workspace.fs.readDirectory(folder)).map(([name]) => name));
    let name = `${base}.sql`;
    for (let i = 1; fresh && existing.has(name); i++) {
      name = `${base}_${i}.sql`;
    }
    const uri = vscode.Uri.joinPath(folder, name);
    if (!existing.has(name)) {
      await vscode.workspace.fs.writeFile(uri, Buffer.from(content));
    }
    if (!this.binding(uri)) {
      await this.bind(uri, location);
    }
    await vscode.window.showTextDocument(uri, { preview: false });
  }

  async execute(mode: 'statement' | 'all' | 'explain'): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const binding = editor && this.binding(editor.document.uri);
    if (!editor || !binding) {
      void vscode.window.showWarningMessage('Attach a data source to this SQL file first.');
      return;
    }
    const { document } = editor;
    const state = this.state(document.uri);
    if (state.running) {
      void vscode.window.showWarningMessage('A statement is already running in this console.');
      return;
    }
    const { source } = binding;
    const statements = this.pick(editor, source, mode);
    if (!statements.length) {
      return;
    }
    const version = document.version;
    state.running = true;
    this.updateContext();
    try {
      if (mode !== 'explain' && !(await this.confirm(statements, source))) {
        return;
      }
      this.diagnostics.delete(document.uri);
      await this.results.start();
      const session = await this.session(state, binding);
      const limit = vscode.workspace.getConfiguration('tabledeck').get<number>('resultLimit', 500);
      let position = 0;
      for (const statement of statements) {
        position++;
        if (state.manual && !state.inTransaction) {
          await session.query('BEGIN');
          state.inTransaction = true;
        }
        this.results.log(statement.text, 'sql');
        const started = performance.now();
        try {
          const sets = await session.query(mode === 'explain' ? `EXPLAIN ${statement.text}` : statement.text, { limit });
          const elapsed = Math.round(performance.now() - started);
          for (const set of sets) {
            if (set.fields.length) {
              this.results.add(this.title(statement.text, position), set, source.engine);
              this.results.log(`${set.rows.length}${set.truncated ? '+' : ''} rows retrieved in ${elapsed} ms`);
            } else {
              this.results.log(`${set.command || 'Completed'}${set.affected === null ? '' : `: ${set.affected} rows affected`} in ${elapsed} ms`);
            }
          }
        } catch (error) {
          if (document.version === version) {
            this.mark(document, statement, error as Error & { position?: string }, mode === 'explain' ? 'EXPLAIN '.length : 0);
          }
          throw error;
        }
      }
    } catch (error) {
      this.results.log((error as Error).message || String(error), 'error');
    } finally {
      state.running = false;
      this.updateContext();
    }
  }

  async cancel(): Promise<void> {
    const state = this.activeState();
    if (state?.running) {
      await state.session?.cancel();
    }
  }

  async toggleTransactionMode(): Promise<void> {
    const state = this.activeState();
    if (!state || state.running) {
      return;
    }
    if (state.manual && state.inTransaction) {
      const answer = await vscode.window.showWarningMessage('This console has an open transaction.', { modal: true }, 'Commit', 'Roll Back');
      if (!answer) {
        return;
      }
      await this.finish(answer === 'Commit' ? 'COMMIT' : 'ROLLBACK');
      if (state.inTransaction) {
        return;
      }
    }
    state.manual = !state.manual;
    this.updateContext();
  }

  async finish(command: 'COMMIT' | 'ROLLBACK'): Promise<void> {
    const state = this.activeState();
    if (!state?.session || state.running || !state.inTransaction) {
      return;
    }
    state.running = true;
    try {
      const [{ command: actual }] = await state.session.query(command);
      state.inTransaction = false;
      if (command === 'COMMIT' && actual === 'ROLLBACK') {
        this.results.log('The transaction had failed, so the server rolled it back instead of committing', 'error');
      } else {
        this.results.log(command === 'COMMIT' ? 'Transaction committed' : 'Transaction rolled back');
      }
    } catch (error) {
      state.inTransaction = false;
      this.results.log((error as Error).message, 'error');
    } finally {
      state.running = false;
      this.updateContext();
    }
  }

  private pick(editor: vscode.TextEditor, source: DataSource, mode: 'statement' | 'all' | 'explain'): Statement[] {
    const { document, selection } = editor;
    const text = document.getText();
    if (mode !== 'all' && !selection.isEmpty) {
      const base = document.offsetAt(selection.start);
      return splitStatements(document.getText(selection), source.engine).map((s) => ({ ...s, start: s.start + base, end: s.end + base }));
    }
    const statements = splitStatements(text, source.engine);
    if (mode === 'all') {
      return statements;
    }
    const current = statementAt(statements, document.offsetAt(selection.active), text);
    return current ? [current] : [];
  }

  private async confirm(statements: Statement[], source: DataSource): Promise<boolean> {
    if (!vscode.workspace.getConfiguration('tabledeck').get<boolean>('confirmUnsafeStatements', true)) {
      return true;
    }
    const reasons = statements.map((s) => unsafeReason(s.text, source.engine)).filter((r) => r !== null);
    if (!reasons.length) {
      return true;
    }
    const answer = await vscode.window.showWarningMessage(`Unsafe query on ${source.name}: ${[...new Set(reasons)].join(', ')}`, { modal: true }, 'Execute');
    return answer === 'Execute';
  }

  private title(sql: string, position: number): string {
    const table = /\bfrom\s+([\w."`]+)/i.exec(sql)?.[1].replace(/["`]/g, '');
    return table ?? `Result ${position}`;
  }

  private mark(document: vscode.TextDocument, statement: Statement, error: Error & { position?: string }, prefix: number): void {
    const offset = error.position ? Math.max(0, [...statement.text].slice(0, Number(error.position) - 1 - prefix).join('').length) : 0;
    const start = document.positionAt(statement.start + offset);
    const end = error.position ? (document.getWordRangeAtPosition(start)?.end ?? start.translate(0, 1)) : document.positionAt(statement.end);
    const diagnostic = new vscode.Diagnostic(new vscode.Range(start, end), error.message, vscode.DiagnosticSeverity.Error);
    diagnostic.source = 'TableDeck';
    this.diagnostics.set(document.uri, [diagnostic]);
  }

  private async session(state: State, { source, database, schema }: Location & { source: DataSource }): Promise<Session> {
    if (state.session) {
      return state.session;
    }
    const mysql = source.engine === 'mysql';
    const session = await this.connections.open(source, mysql ? schema || database : database);
    if (!mysql && schema && schema !== 'public') {
      await session.query(`SET search_path TO ${quoteIdent(schema, 'postgres')}, public`);
    }
    session.onNotice((message) => this.results.log(message));
    session.onClose(() => {
      if (state.session === session) {
        if (state.inTransaction) {
          this.results.log('The connection closed, the open transaction was rolled back', 'error');
        }
        state.session = undefined;
        state.inTransaction = false;
        this.updateContext();
      }
    });
    state.session = session;
    return session;
  }

  private async release(uri: vscode.Uri): Promise<void> {
    const state = this.states.get(uri.toString());
    this.states.delete(uri.toString());
    this.diagnostics.delete(uri);
    await state?.session?.close().catch(() => undefined);
  }

  private bindings(): Record<string, Location> {
    return this.context.globalState.get<Record<string, Location>>(BINDINGS_KEY, {});
  }

  private state(uri: vscode.Uri): State {
    const key = uri.toString();
    const state = this.states.get(key) ?? { running: false, manual: false, inTransaction: false };
    this.states.set(key, state);
    return state;
  }

  private activeState(): State | undefined {
    const uri = vscode.window.activeTextEditor?.document.uri;
    return uri && this.binding(uri) ? this.state(uri) : undefined;
  }

  private updateContext(): void {
    const uri = vscode.window.activeTextEditor?.document.uri;
    const binding = uri && this.binding(uri);
    const state = binding && this.state(uri);
    const set = (key: string, value: boolean) => vscode.commands.executeCommand('setContext', `tabledeck.${key}`, value);
    void set('attached', !!binding);
    void set('running', !!state?.running);
    void set('manualTx', !!state?.manual);
    if (!binding || !state) {
      this.status.hide();
      return;
    }
    const scope = [binding.source.engine === 'postgres' ? binding.database : '', binding.schema].filter(Boolean).join('.');
    this.status.text = `$(database) ${binding.source.name}${scope ? ` / ${scope}` : ''}  Tx: ${state.manual ? 'Manual' : 'Auto'}${state.inTransaction ? ' $(circle-filled)' : ''}${state.running ? ' $(sync~spin)' : ''}`;
    this.status.tooltip = `${path.basename(uri.path)}\nClick to switch the transaction mode`;
    this.status.show();
  }
}
