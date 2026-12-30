import * as vscode from 'vscode';
import { exportToFile } from './export';
import type { Format } from './sql/format';
import type { Engine, ResultSet } from './types';
import { webviewHtml, webviewOptions } from './webviewHtml';

export class ResultsView implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private ready = false;
  private queue: unknown[] = [];
  private results: { result: ResultSet; engine: Engine }[] = [];

  constructor(private extensionUri: vscode.Uri) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = webviewOptions(this.extensionUri);
    view.onDidDispose(() => {
      this.view = undefined;
      this.ready = false;
    });
    view.webview.onDidReceiveMessage(async (message) => {
      if (message.type === 'ready') {
        this.ready = true;
        this.queue.splice(0).forEach((m) => view.webview.postMessage(m));
      } else if (message.type === 'copy') {
        await vscode.env.clipboard.writeText(message.text);
      } else if (message.type === 'export') {
        await this.export(message.index, message.format);
      }
    });
    view.webview.html = webviewHtml(view.webview, this.extensionUri, 'results');
  }

  async start(): Promise<void> {
    this.results = [];
    this.post({ type: 'start' });
    if (this.view) {
      this.view.show(true);
    } else {
      await vscode.commands.executeCommand('tabledeck.results.focus', { preserveFocus: true });
    }
  }

  add(title: string, result: ResultSet, engine: Engine): void {
    this.results.push({ result, engine });
    this.post({ type: 'result', title, result, engine });
  }

  log(text: string, level: 'sql' | 'info' | 'error' = 'info'): void {
    this.post({ type: 'log', text, level, time: new Date().toLocaleTimeString('en-GB') });
  }

  private post(message: unknown): void {
    if (this.view && this.ready) {
      void this.view.webview.postMessage(message);
    } else {
      this.queue.push(message);
    }
  }

  private async export(index: number, format: Format): Promise<void> {
    const entry = this.results[index];
    if (!entry) {
      return;
    }
    const { result, engine } = entry;
    try {
      await exportToFile('result', format, { target: 'result', engine }, async (start, write) => {
        start(result.fields.map((f) => f.name));
        await write(result.rows);
      });
    } catch (error) {
      void vscode.window.showErrorMessage((error as Error).message);
    }
  }
}
